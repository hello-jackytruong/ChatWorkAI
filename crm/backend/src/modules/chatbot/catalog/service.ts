import { renderReplyInstructions, type ReplyBehavior } from '../reply-behavior.js';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';
import { check, field, found, page, revision, rows, sql, stringList, type Tx } from './db.js';
import { validateCapability } from './capabilities.js';
import { documentAccess, type Viewer } from './scope.js';
import { connectedToolOptions } from '../engine/connected-tools.js';
import type { Permission } from '../policy.js';
import { internalMcpTools } from '../../mcp-auth/internal-tool-policy.js';

import { readTurnLimit } from '../engine/turn-budget.js';

type Input = Record<string, unknown>;

function turnLimit(value: unknown, min: number, max: number) {
  try {
    return readTurnLimit(value, min, max);
  } catch (error) {
    check(false, (error as Error).message);
  }
}
function assistantFields(body: Input) {
  const avatar = field(body.avatar, 2048);
  check(!avatar || /^https:\/\//i.test(avatar) || /^\/(?!\/)/.test(avatar), 'URL ảnh không hợp lệ.');
  const permission = body.permission as Permission | null | undefined;
  check(permission == null || ['suggest', 'read_docs', 'write', 'full'].includes(permission), 'Quyền của trợ lý không hợp lệ.');
  check(body.customerProfiles == null || typeof body.customerProfiles === 'boolean', 'Cài đặt hồ sơ khách hàng không hợp lệ.');
  check(body.customerProfiles !== true || (body.provider ?? 'openai') === 'openai', 'Công cụ hồ sơ cần model hỗ trợ gọi công cụ.');
  const remote = body.mcpToolIds;
  check(remote == null || (Array.isArray(remote) && remote.length <= 32 &&
    remote.every(id => typeof id === 'string' && /^mcp:[\w-]{1,48}\/[\w.-]{1,128}$/.test(id))), 'Danh sách công cụ MCP không hợp lệ.');
  return {
    name: field(body.name, 160, true),
    avatar,
    role: field(body.role, 1200),
    prompt: field(body.prompt, 32000),
    provider: field(body.provider ?? 'openai', 100, true),
    model: field(body.model ?? '', 160),
    reasoning: field(body.reasoning ?? 'default', 40, true),
    skillRevisionIds: stringList(body.skillRevisionIds ?? [], 32),
    toolAllowlist: stringList(body.toolAllowlist ?? [], 16),
    customerProfiles: body.customerProfiles === true,
    maxModelCalls: turnLimit(body.maxModelCalls, 1, 6),
    maxToolCalls: turnLimit(body.maxToolCalls, 0, 20),
    permission: permission ?? null,
    documentIds: body.documentIds == null ? null : stringList(body.documentIds, 300),
    mcpToolIds: remote == null ? null : [...new Set(remote as string[])],
  };
}
export type AssistantFields = ReturnType<typeof assistantFields>;
export function assistantMcpToolIds(toolAllowlist: unknown, mcpToolIds: unknown): string[] {
  const internal = internalMcpTools.filter(tool => tool !== 'add_contact_note' &&
    Array.isArray(toolAllowlist) && toolAllowlist.includes(tool));
  const connected = Array.isArray(mcpToolIds)
    ? mcpToolIds.filter((tool): tool is string => typeof tool === 'string' && /^mcp:[\w-]{1,48}\/[\w.-]{1,128}$/.test(tool))
    : [];
  return [...new Set([...internal, ...connected])];
}

export async function scopeAssistantDocuments<T extends Pick<AssistantFields, 'documentIds'>>(v: Viewer, items: T[]): Promise<T[]> {
  const documentIds = [...new Set(items.flatMap(item => item.documentIds ?? []))];
  if (!documentIds.length) return items;
  const visible = v.canReadKnowledge
    ? await rows<{ id: string }>(sql`SELECT d.id FROM chatbot_documents d
      WHERE ${documentAccess(v)} AND d.id IN (${Prisma.join(documentIds)})`)
    : [];
  const allowed = new Set(visible.map(row => row.id));
  return items.map(item => ({
    ...item, documentIds: item.documentIds?.filter(id => allowed.has(id)) ?? null,
  }));
}

async function validateResources(v: Viewer, id: string, draft: AssistantFields, tx?: Tx) {
  if (assistantMcpToolIds(draft.toolAllowlist, draft.mcpToolIds).length) {
    check(v.canUseMcp, 'Cần quyền dùng MCP để chọn công cụ CRM.', 403);
  }
  if (draft.documentIds?.length) {
    check(v.canReadKnowledge, 'Cần quyền đọc tài liệu để gắn cho trợ lý.', 403);
    const allowed = await rows(sql`SELECT d.id FROM chatbot_documents d WHERE ${documentAccess(v)}
      AND (d.assistant_id IS NULL OR d.assistant_id=${id})
      AND d.id IN (${Prisma.join(draft.documentIds)})`, tx);
    check(allowed.length === draft.documentIds.length, 'Một số tài liệu nằm ngoài phạm vi truy cập hoặc thuộc trợ lý khác.');
  }
  if (draft.mcpToolIds?.length) {
    const allowed = new Set((await connectedToolOptions(v.orgId, tx)).connections.flatMap(c => c.tools.map(t => t.id)));
    check(draft.provider === 'openai' && draft.mcpToolIds.every(id => allowed.has(id)), 'Model hoặc tổ chức chưa hỗ trợ một công cụ MCP đã chọn.');
  }
}
export async function assistantResourceOptions(v: Viewer, id: string | null) {
  const org = v.orgId;
  if (id) {
    const current = await assistant(org, id);
    check(!current.archived, 'Trợ lý đã lưu trữ.', 409);
  }
  const documents = v.canReadKnowledge ? await rows(sql`SELECT d.id,d.title,(CASE
    WHEN d.thread_id IS NOT NULL THEN 'Hội thoại · ' || a.display_name
    WHEN d.account_id IS NOT NULL THEN 'Nick · ' || a.display_name
    WHEN d.assistant_id IS NULL THEN 'Tổ chức' ELSE 'Trợ lý này' END) AS scope
    FROM chatbot_documents d JOIN LATERAL (
      SELECT state,effective_until FROM chatbot_document_versions v
      WHERE v.org_id=d.org_id AND v.document_id=d.id AND v.state IN ('published','revoked') AND v.effective_from<=now()
      ORDER BY v.revision DESC LIMIT 1
    ) v ON v.state='published' AND (v.effective_until IS NULL OR v.effective_until>now())
    LEFT JOIN zalo_accounts a ON a.org_id=d.org_id AND a.id=d.account_id
    WHERE ${documentAccess(v)} AND (d.assistant_id IS NULL OR d.assistant_id=${id})
    ORDER BY d.title,d.id`) : [];
  return { documents, connections: v.canUseMcp ? (await connectedToolOptions(org)).connections : [] };
}
type AssistantRow = {
  id: string;
  revision: number;
  archived: boolean;
  draft: AssistantFields;
  publishedRevisionId: string | null;
};
type RevisionRow = { id: string; revision: number; payload: AssistantFields; createdAt: Date };
const assistantCols = sql`id,revision,archived,draft,published_revision_id AS "publishedRevisionId"`;
const revCols = sql`id,revision,payload,created_at AS "createdAt"`;
function dto(row: AssistantRow) {
  const { draft, ...rest } = row;
  return { ...draft, ...rest };
}

async function assistant(org: string, id: string, tx?: Tx, lock = false) {
  return found(
    (
      await rows<AssistantRow>(
        sql`SELECT ${assistantCols} FROM chatbot_assistants WHERE org_id=${org} AND id=${id} ${lock ? sql`FOR UPDATE` : Prisma.empty}`,
        tx,
      )
    )[0],
  );
}
export async function getAssistant(org: string, id: string) {
  return dto(await assistant(org, id));
}
export async function assistants(org: string, params: Input) {
  return {
    items: (
      await rows<AssistantRow>(
        sql`SELECT ${assistantCols} FROM chatbot_assistants WHERE org_id=${org} AND NOT archived ORDER BY draft->>'name',id ${page(params)}`,
      )
    ).map(dto),
  };
}
export async function createAssistant(v: Viewer, body: Input) {
  const org = v.orgId;
  const id = randomUUID(),
    draft = assistantFields({ ...body, permission: body.permission ?? 'read_docs', documentIds: body.documentIds ?? [], mcpToolIds: body.mcpToolIds ?? [] });
  await validateResources(v, id, draft);
  const [row] = await rows<AssistantRow>(
    sql`INSERT INTO chatbot_assistants(id,org_id,draft) VALUES(${id},${org},${JSON.stringify(draft)}::jsonb) RETURNING ${assistantCols}`,
  );
  return dto(row);
}
export async function saveAssistant(v: Viewer, id: string, body: Input, archive = false) {
  const org = v.orgId;
  return tenantTransaction(async (tx) => {
    const current = await assistant(org, id, tx, true);
    revision(body.expectedRevision, current.revision);
    check(!current.archived, 'Trợ lý đã lưu trữ.', 409);
    const draft = assistantFields({
      ...current.draft, ...body,
      permission: body.permission ?? current.draft.permission,
      documentIds: body.documentIds ?? current.draft.documentIds,
      mcpToolIds: body.mcpToolIds ?? current.draft.mcpToolIds,
    });
    if (!archive) await validateResources(v, id, draft, tx);
    return dto(
      (
        await rows<AssistantRow>(
          sql`UPDATE chatbot_assistants SET revision=revision+1,draft=${JSON.stringify(draft)}::jsonb,archived=${archive}
      WHERE org_id=${org} AND id=${id} RETURNING ${assistantCols}`,
          tx,
        )
      )[0],
    );
  });
}

type SkillRow = {
  id: string;
  revisionId: string;
  revision: number;
  enabled: boolean;
  name: string;
  description: string;
  instructions: string;
};
const skillCols = sql`s.id,r.id AS "revisionId",r.revision,s.enabled,r.name,r.description,r.instructions`;
const skillJoin = sql`FROM chatbot_skills s JOIN chatbot_skill_revisions r ON r.org_id=s.org_id AND r.skill_id=s.id`;
async function resolveSkills(org: string, ids: string[], tx?: Tx) {
  if (!ids.length) return [];
  const data = await rows<SkillRow>(
    sql`SELECT ${skillCols} ${skillJoin} WHERE s.org_id=${org} AND s.enabled AND r.id IN (${Prisma.join(ids)})`,
    tx,
  );
  check(
    data.length === ids.length && new Set(data.map((s) => s.id)).size === ids.length,
    'Skill đã bị tắt, không tồn tại hoặc bị lặp.',
  );
  return ids.map((id) => data.find((r) => r.revisionId === id)!);
}
export async function publishAssistant(v: Viewer, id: string, expected: unknown) {
  await validateAssistantPublication(v.orgId, id, expected);
  return tenantTransaction(tx => publishValidatedAssistant(v, id, expected, tx));
}

export async function validateAssistantPublication(org: string, id: string, expected: unknown) {
  const before = await assistant(org, id);
  revision(expected, before.revision);
  await validateCapability(org, before.draft);
}

export async function publishValidatedAssistant(v: Viewer, id: string, expected: unknown, tx: Tx) {
  const { orgId: org, userId: user } = v;
  const current = await assistant(org, id, tx, true);
  revision(expected, current.revision);
  check(!current.archived, 'Trợ lý đã lưu trữ.', 409);
  await validateResources(v, id, current.draft, tx);
  await resolveSkills(org, current.draft.skillRevisionIds, tx);
  const rid = randomUUID(),
    next = current.revision + 1;
  await tx.$executeRaw`INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
    VALUES(${rid},${org},${id},${next},${JSON.stringify(current.draft)}::jsonb,${user})`;
  const [published] = await rows<AssistantRow>(sql`UPDATE chatbot_assistants SET revision=${next},published_revision_id=${rid}
    WHERE org_id=${org} AND id=${id} RETURNING ${assistantCols}`, tx);
  return dto(published);
}
export async function assistantRevisions(org: string, id: string, params: Input) {
  await assistant(org, id);
  return {
    items: (
      await rows<RevisionRow>(sql`SELECT ${revCols} FROM chatbot_assistant_revisions WHERE org_id=${org} AND assistant_id=${id}
    ORDER BY revision DESC ${page(params)}`)
    ).map((r) => ({ ...r.payload, id: r.id, revision: r.revision, createdAt: r.createdAt })),
  };
}
export async function getAssistantRevision(org: string, id: string, rid: string) {
  const row = found(
    (
      await rows<RevisionRow>(sql`SELECT ${revCols} FROM chatbot_assistant_revisions
    WHERE org_id=${org} AND assistant_id=${id} AND id=${rid}`)
    )[0],
  );
  return { ...row.payload, id: row.id, revision: row.revision, createdAt: row.createdAt };
}
type PromptChannel = 'app' | 'zalo';

function channelPrompt(prompt: string | null | undefined, channel: PromptChannel) {
  return (prompt ?? '').replace(/^<!-- chatbot-channel:(app|zalo) -->\r?\n([\s\S]*?)^<!-- \/chatbot-channel -->[ \t]*$/gm,
    (_section, tag, content) => tag === channel ? content.trimEnd() : '');
}

export async function compileAssistant(org: string, id: string, revisionId?: string, behavior?: ReplyBehavior, channel: PromptChannel = 'app') {
  const current = await assistant(org, id);
  check(!current.archived, 'Trợ lý đã lưu trữ.', 409);
  const rid = revisionId ?? current.publishedRevisionId;
  check(rid, 'Trợ lý chưa xuất bản.');
  const rev = await getAssistantRevision(org, id, rid);
  const [skills] = await Promise.all([
    resolveSkills(org, rev.skillRevisionIds),
    validateCapability(org, rev, true),
  ]);
  return {
    ...rev,
    id,
    revisionId: rid,
    instructions: [rev.role, renderReplyInstructions(channelPrompt(rev.prompt, channel), behavior), ...skills.map((s) => s.name + '\n' + s.instructions)]
      .filter(Boolean)
      .join('\n\n'),
  };
}
export async function savedAssistantDraft(v: Viewer, id: string, expected: unknown, tx: Tx) {
  const current = await assistant(v.orgId, id, tx, true);
  revision(expected, current.revision);
  check(!current.archived, 'Trợ lý đã lưu trữ.', 409);
  const draft = assistantFields(current.draft);
  await validateResources(v, id, draft, tx);
  await resolveSkills(v.orgId, draft.skillRevisionIds, tx);
  return { draft, draftRevision: current.revision };
}

export async function compileAssistantDraft(org: string, id: string, draft: AssistantFields, behavior?: ReplyBehavior, channel: PromptChannel = 'app') {
  const [skills] = await Promise.all([
    resolveSkills(org, draft.skillRevisionIds),
    validateCapability(org, draft, true),
  ]);
  return {
    ...draft, id, revisionId: null,
    instructions: [draft.role, renderReplyInstructions(channelPrompt(draft.prompt, channel), behavior), ...skills.map(skill => skill.name + '\n' + skill.instructions)]
      .filter(Boolean).join('\n\n'),
  };
}

export async function draftSkillsAvailable(org: string, id: string, draft: AssistantFields) {
  try {
    if ((await assistant(org, id)).archived) return false;
    await resolveSkills(org, draft.skillRevisionIds);
    return true;
  } catch (error) {
    const { CatalogError } = await import('./db.js');
    if (error instanceof CatalogError) return false;
    throw error;
  }
}

export async function skills(org: string, params: Input, id?: string) {
  return {
    items: await rows<SkillRow>(sql`SELECT ${skillCols} ${skillJoin} WHERE s.org_id=${org}
    AND ${id ? sql`s.id=${id}` : sql`s.revision=r.revision`} ORDER BY r.name,r.revision DESC,s.id ${page(params)}`),
  };
}
export async function saveSkill(org: string, body: Input, id?: string) {
  return tenantTransaction(async (tx) => {
    const prev = id
      ? found(
          (
            await rows<SkillRow>(
              sql`SELECT ${skillCols} ${skillJoin} WHERE s.org_id=${org} AND s.id=${id}
      AND s.revision=r.revision FOR UPDATE OF s`,
              tx,
            )
          )[0],
        )
      : null;
    if (prev) revision(body.expectedRevision, prev.revision);
    const merged = { ...prev, ...body },
      sid = id ?? randomUUID(),
      rid = randomUUID(),
      n = (prev?.revision ?? 0) + 1;
    const name = field(merged.name, 160, true),
      description = field(merged.description, 1200),
      instructions = field(merged.instructions, 12000, true);
    const enabled = merged.enabled ?? true;
    check(typeof enabled === 'boolean', 'Trạng thái skill không hợp lệ.');
    if (prev)
      await tx.$executeRaw`UPDATE chatbot_skills SET revision=${n},enabled=${enabled} WHERE org_id=${org} AND id=${sid}`;
    else await tx.$executeRaw`INSERT INTO chatbot_skills(id,org_id,enabled) VALUES(${sid},${org},${enabled})`;
    await tx.$executeRaw`INSERT INTO chatbot_skill_revisions(id,org_id,skill_id,revision,name,description,instructions)
      VALUES(${rid},${org},${sid},${n},${name},${description},${instructions})`;
    return { id: sid, revisionId: rid, revision: n, name, description, instructions, enabled };
  });
}
export async function checkAssistantEvidence(org: string, id: string, rid: string) {
  const { CatalogError } = await import('./db.js');
  try {
    const [current, snapshot] = await Promise.all([assistant(org, id), getAssistantRevision(org, id, rid)]);
    if (current.archived) return false;
    await resolveSkills(org, snapshot.skillRevisionIds);
    return true;
  } catch (err) {
    if (err instanceof CatalogError) return false;
    throw err;
  }
}

export async function availableAssistants(org: string, params: Input) {
  return {
    items: await rows<{
      id: string;
      name: string;
      publishedRevisionId: string;
    }>(sql`SELECT a.id,r.payload->>'name' AS name,r.id AS "publishedRevisionId"
    FROM chatbot_assistants a JOIN chatbot_assistant_revisions r ON r.org_id=a.org_id AND r.assistant_id=a.id AND r.id=a.published_revision_id
    WHERE a.org_id=${org} AND NOT a.archived ORDER BY r.payload->>'name',a.id ${page(params)}`),
  };
}
