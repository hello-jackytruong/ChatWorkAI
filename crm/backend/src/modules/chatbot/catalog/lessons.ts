import { createHash, randomUUID } from 'node:crypto';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';
import { check, field, found, page, revision, rows, sql, type Tx } from './db.js';
import { insertChunks } from './documents.js';
import { splitText } from './ingest.js';
import { documentAccess, manage, verifyScope, type Viewer } from './scope.js';

type Input = Record<string, unknown>;
type Lesson = {
  id: string;
  revision: number;
  kind: 'fact' | 'method' | 'policy';
  text: string;
  state: string;
  assistantId: string | null;
  accountId: string | null;
  threadId: string | null;
  originalThreadId: string | null;
  runId: string | null;
  draftId: string | null;
  documentId: string | null;
  editedBy: string;
  approvedBy: string | null;
};
const cols = sql`id,revision,kind,text,state,assistant_id AS "assistantId",account_id AS "accountId",thread_id AS "threadId",original_thread_id AS "originalThreadId",
  run_id AS "runId",draft_id AS "draftId",document_id AS "documentId",edited_by AS "editedBy",approved_by AS "approvedBy"`;
export async function listLessons(v: Viewer, params: Input) {
  const agent = field(params.assistantId, 160);
  return {
    items:
      await rows<Lesson>(sql`SELECT ${cols} FROM chatbot_lessons d WHERE ${documentAccess(v)} AND (${v.manager} OR d.state='published') AND (${!agent} OR d.assistant_id=${agent} OR d.assistant_id IS NULL)
    ORDER BY d.id ${page(params)}`),
  };
}
async function load(v: Viewer, id: string, tx: Tx) {
  return found(
    (
      await rows<Lesson>(
        sql`SELECT ${cols} FROM chatbot_lessons d WHERE ${documentAccess(v)} AND id=${id} FOR UPDATE`,
        tx,
      )
    )[0],
  );
}
async function snapshot(v: Viewer, l: Lesson, tx: Tx) {
  await tx.$executeRaw`INSERT INTO chatbot_lesson_revisions(id,org_id,lesson_id,revision,payload)
    VALUES(${randomUUID()},${v.orgId},${l.id},${l.revision},${JSON.stringify(l)}::jsonb)`;
  return l;
}
async function sourceScope(v: Viewer, input: Input, tx: Tx, old: Lesson | null) {
  const runId = field(input.runId, 160) || null,
    draftId = field(input.draftId, 160) || null;
  check(!draftId || runId, 'Cần chọn lượt gốc của bản nháp.');
  if (!runId) {
    const scope = await verifyScope(v, input, tx);
    if (v.patNickScope && old) check(
      old.assistantId === scope.assistantId && old.accountId === scope.accountId && old.threadId === scope.threadId,
      'Đổi phạm vi bài học trong CRM.', 403);
    if (old?.originalThreadId && old.threadId !== scope.threadId)
      check(input.reviewedForSharing === true, 'Cần xác nhận chia sẻ ngoài hội thoại.');
    return {
      ...scope,
      runId,
      draftId,
      originalThreadId: scope.threadId === old?.threadId ? (old?.originalThreadId ?? null) : null,
    };
  }
  const r = found(
    (
      await rows<{
        assistantId: string;
        threadId: string | null;
        accountId: string | null;
        kind: string;
        originalThreadId: string | null;
        principal: string | null;
      }>(
        sql`
    SELECT assistant_id AS "assistantId",thread_id AS "threadId",account_id AS "accountId",original_thread_id AS "originalThreadId",kind,principal_id AS principal
    FROM chatbot_runs WHERE org_id=${v.orgId} AND id=${runId}`,
        tx,
      )
    )[0],
  );
  check(r.kind === 'customer' || r.principal === v.userId, 'Không có quyền xem lượt này.', 404);
  await verifyScope(v, r, tx);
  if (draftId)
    found(
      (
        await rows(
          sql`SELECT id FROM chatbot_drafts WHERE org_id=${v.orgId} AND id=${draftId} AND run_id=${runId}
    AND conversation_id=${r.threadId} AND account_id=${r.accountId}`,
          tx,
        )
      )[0],
    );
  const scope = await verifyScope(
    v,
    { assistantId: r.assistantId, accountId: r.accountId, threadId: r.threadId, ...input },
    tx,
  );
  if (v.patNickScope) check(
    scope.assistantId === r.assistantId && scope.accountId === r.accountId && scope.threadId === r.threadId,
    'Chia sẻ nguồn của bài học trong CRM.', 403);
  check(
    (scope.assistantId === r.assistantId &&
      (!r.accountId || scope.accountId === r.accountId) && (!r.threadId || scope.threadId === r.threadId)) ||
      input.reviewedForSharing === true,
    'Cần xác nhận đã xem và loại dữ liệu cá nhân khi chia sẻ ngoài phạm vi của lượt gốc.',
  );
  return {
    ...scope,
    runId,
    draftId,
    originalThreadId: scope.threadId === r.threadId ? r.originalThreadId : null,
  };
}
export async function saveLesson(v: Viewer, body: Input, id?: string) {
  manage(v);
  return tenantTransaction(async (tx) => {
    const prev = id ? await load(v, id, tx) : null;
    if (prev) {
      revision(body.expectedRevision, prev.revision);
      check(prev.state === 'draft', 'Bài học đã duyệt hoặc thu hồi. Hãy tạo bản nháp mới.', 409);
      check(body.runId === undefined || body.runId === prev.runId, 'Không thể thay nguồn gốc.');
      check(body.draftId === undefined || body.draftId === prev.draftId, 'Không thể thay nguồn gốc.');
    }
    const input = { ...prev, ...body };
    const kind = field(input.kind, 12, true),
      text = field(input.text, 8000, true),
      sid = id ?? randomUUID();
    check(['fact', 'method', 'policy'].includes(kind), 'Loại bài học không hợp lệ.');
    const s = await sourceScope(v, input, tx, prev);
    if (prev)
      await tx.$executeRaw`UPDATE chatbot_lessons SET revision=revision+1,kind=${kind},text=${text},assistant_id=${s.assistantId},
      account_id=${s.accountId},thread_id=${s.threadId},original_thread_id=${s.originalThreadId},edited_by=${v.userId} WHERE org_id=${v.orgId} AND id=${sid}`;
    else
      await tx.$executeRaw`INSERT INTO chatbot_lessons(id,org_id,kind,text,assistant_id,account_id,thread_id,original_thread_id,edited_by,run_id,draft_id)
      VALUES(${sid},${v.orgId},${kind},${text},${s.assistantId},${s.accountId},${s.threadId},${s.originalThreadId},${v.userId},${s.runId},${s.draftId})`;
    return snapshot(v, await load(v, sid, tx), tx);
  });
}
async function publishFact(v: Viewer, l: Lesson, tx: Tx) {
  const id = randomUUID(),
    vid = randomUUID(),
    title = 'Bài học nghiệp vụ',
    data = Buffer.from(l.text);
  await tx.$executeRaw`INSERT INTO chatbot_documents(id,org_id,title,assistant_id,account_id,thread_id,original_thread_id,created_by)
     VALUES(${id},${v.orgId},${title},${l.assistantId},${l.accountId},${l.threadId},${l.originalThreadId},${v.userId})`;
  await tx.$executeRaw`INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,state,previewed_by,published_by,effective_from)
     VALUES(${vid},${v.orgId},${id},1,'lesson.txt','text/plain',${createHash('sha256').update(data).digest('hex')},${data},'published',${v.userId},${v.userId},now())`;
  await insertChunks(tx, v.orgId, vid, splitText(l.text, { lesson: l.id, revision: l.revision + 1 }), title);
  return id;
}
export async function transitionLesson(v: Viewer, id: string, body: Input, revoke: boolean) {
  manage(v);
  return tenantTransaction(async (tx) => {
    const l = await load(v, id, tx);
    revision(body.expectedRevision, l.revision);
    check(revoke ? l.state !== 'revoked' : l.state === 'draft', 'Trạng thái bài học đã thay đổi.', 409);
    let doc = l.documentId;
    if (!revoke && l.kind === 'fact') doc = await publishFact(v, l, tx);
    if (revoke && doc)
      await tx.$executeRaw`UPDATE chatbot_document_versions SET state='revoked' WHERE org_id=${v.orgId} AND document_id=${doc}`;
    await tx.$executeRaw`UPDATE chatbot_lessons SET revision=revision+1,state=${revoke ? 'revoked' : 'published'},document_id=${doc},
      approved_by=${revoke ? l.approvedBy : v.userId},edited_by=${v.userId} WHERE org_id=${v.orgId} AND id=${id}`;
    return snapshot(v, await load(v, id, tx), tx);
  });
}
