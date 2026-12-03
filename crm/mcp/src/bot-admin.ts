import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, segment, tool, type CrmClient, type McpScope } from './client.ts';

const base = '/chatbot';
const list = { limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().nonnegative().optional() };
const label = z.string().trim().min(1).max(160);
const revision = z.number().int().positive();
const expected = { expectedRevision: revision };
const epoch = { expectedEpoch: z.number().int().nonnegative() };
const confirm = z.literal(true).describe('Confirm the described effect.');
const mode = z.enum(['human', 'draft', 'auto']);
const permission = z.enum(['suggest', 'read_docs', 'write', 'full']);
const remoteToolId = z.string().regex(/^mcp:[\w-]{1,48}\/[\w.-]{1,128}$/);
const assistantFields = {
  avatar: z.string().max(2048).nullable().optional(), role: z.string().max(1200).optional(),
  prompt: z.string().max(20000).optional(), provider: z.string().max(100).optional(),
  model: z.string().max(160).optional(), reasoning: z.enum(['default', 'low', 'medium', 'high']).optional(),
  skillRevisionIds: z.array(id).max(32).optional(), toolAllowlist: z.array(id).max(8).optional(),
  permission: permission.optional(), documentIds: z.array(id).max(300).optional(),
  mcpToolIds: z.array(remoteToolId).max(32).optional(),
};
const skillFields = { name: label, enabled: z.boolean().optional(), description: z.string().max(1200).optional(), instructions: z.string().min(1).max(12000) };
const scopeFields = { assistantId: id.nullable().optional(), accountId: id.nullable().optional(), threadId: id.nullable().optional() };
const lessonFields = { ...scopeFields, kind: z.enum(['fact', 'method', 'policy']), text: z.string().min(1).max(8000), reviewedForSharing: confirm.optional() };
const ref = z.strictObject({ accountId: id, chatId: id, name: label.optional() });
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable();
const minutes = z.number().int().min(0).max(240).nullable();
const alias = z
  .string()
  .min(3)
  .max(34)
  .regex(/^\[[\p{L}\p{N}_ -]{1,32}\]$/u);
const behavior = z
  .strictObject({
    allowClosingSilence: z.boolean(),
    reactionsEnabled: z.boolean(),
    splitMode: z.enum(['single', 'contextual']),
    maxMessages: z.number().int().min(1).max(10),
    aliases: z.strictObject({ silent: alias, heart: alias, like: alias, split: alias }).partial(),
  })
  .partial();
const replyPlan = z.strictObject({
  version: z.literal(1),
  messages: z.array(z.string().min(1).max(10000)).max(10),
  reaction: z.strictObject({ kind: z.enum(['heart', 'like']), targetMessageId: id }).nullable(),
});
const policy = z.strictObject({
  replyBehavior: behavior.optional(),
  audience: z.enum(['all', 'nhom', 'chon']).optional(), automateGroups: z.boolean().optional(),
  replyWhen: z.enum(['mention', 'auto', 'always']).optional(), typing: z.boolean().optional(),
  people: z.array(ref).max(2000).optional(), groups: z.array(ref).max(2000).optional(),
  blocked: z.array(ref).max(2000).optional(),
  exceptions: z.array(ref.extend({ waitSeconds: z.number().int().min(0).max(60).nullable().optional() })).max(20).optional(),
  skipLabels: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  startTime: clock.optional(), endTime: clock.optional(), waitSeconds: z.number().int().min(0).max(60).nullable().optional(),
  holdMinutes: minutes.optional(), acceptFriends: z.boolean().optional(),
  escalatePrivate: z.boolean().nullable().optional(), staffContact: ref.nullable().optional(), bellGapMinutes: minutes.optional(),
});
const botFields = {
  name: label, assistantId: id, mode, accountIds: z.array(id).min(1).max(40),
  avatar: z.string().max(2048).nullable().optional(), config: policy.optional(),
};
const connectionFields = {
  name: label,
  url: z.url({ protocol: /^https$/ }).max(2048),
  readOnlyTools: z.array(z.string().regex(/^[\w.-]{1,128}$/)).min(1).max(32),
  secretRef: id.nullable().optional().describe('CRM secret reference ID. Manage secret values in the signed-in CRM credential flow.'),
  enabled: z.boolean().optional(),
};
const maxDocumentBytes = 512 * 1024;
const source = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(100_000) }),
  z.strictObject({ type: z.literal('google'), url: z.url({ protocol: /^https$/ }).max(2048) }),
  z.strictObject({
    type: z.literal('file'),
    filename: z.string().min(1).max(180).regex(/^[^/\\\x00-\x1f]+$/),
    base64: z.base64().min(4).max(Math.ceil(maxDocumentBytes / 3) * 4),
  }),
]);
const idempotencyKey = z.string().regex(/^[\w.:-]{1,128}$/);
const assistant = (id: string) => '/assistants/' + segment(id);
const skill = (id: string) => '/skills/' + segment(id);
const document = (id: string) => '/documents/' + segment(id);
const version = (id: string) => '/documents/versions/' + segment(id);
const lesson = (id: string) => '/lessons/' + segment(id);
const bot = (id: string) => '/bots/' + segment(id);
const thread = (id: string) => '/threads/' + segment(id);
const draft = (id: string) => '/drafts/' + segment(id);
const session = (id: string) => '/sessions/' + segment(id) + '/messages';
const connection = (id: string) => '/mcp-connections/' + segment(id);

function optionalFields<T extends z.ZodRawShape>(fields: T) {
  return z.object(fields).partial().shape;
}

export function registerBotAdminTools(server: McpServer, crm: CrmClient) {
  if (['0', 'false'].includes(process.env.MCP_CHATBOT_ADMIN_ENABLED?.trim().toLowerCase() ?? '')) return;
  const request = (path: string, options?: Parameters<CrmClient>[1]) => crm(base + path, options);
  const expose = <S extends z.ZodRawShape>(
    name: string, description: string, input: S,
    execute: (args: z.output<z.ZodObject<S>>) => Promise<unknown>,
    scope: McpScope = 'crm:admin', writes = false, destructive = false,
  ) => tool(server, name, description, input, execute, !writes, destructive, scope);
  const read = 'crm:read', write = 'crm:write', admin = 'crm:admin';

  expose('list_chatbot_assistants', 'List organization assistant drafts and their published version IDs.', list,
    query => request('/assistants', { query }));
  expose('get_chatbot_assistant', 'Read an organization assistant draft and its revision.', { assistantId: id },
    ({ assistantId }) => request(assistant(assistantId)));
  expose('create_chatbot_assistant', 'Save a new unpublished assistant draft.', { name: label, ...assistantFields },
    body => request('/assistants', { method: 'POST', body }), admin, true);
  expose('update_chatbot_assistant', 'Save assistant draft settings including selected skills, documents and tools. Supply the current draft revision.', {
    assistantId: id, ...expected, name: label.optional(), ...assistantFields,
  }, ({ assistantId, ...body }) => request(assistant(assistantId), { method: 'PUT', body }), admin, true);
  expose('publish_chatbot_assistant', 'Publish the selected saved assistant revision for live use with confirmPublish set to true.', {
    assistantId: id, ...expected, confirmPublish: confirm,
  }, ({ assistantId, ...body }) => request(assistant(assistantId) + '/publish', { method: 'POST', body }), admin, true, true);
  expose('archive_chatbot_assistant', 'Archive an organization assistant at the current revision.', {
    assistantId: id, ...expected, confirmArchive: confirm,
  }, ({ assistantId, ...query }) => request(assistant(assistantId), { method: 'DELETE', query }), admin, true, true);
  expose('list_chatbot_assistant_revisions', 'List immutable published assistant revisions.', { assistantId: id, ...list },
    ({ assistantId, ...query }) => request(assistant(assistantId) + '/revisions', { query }));
  expose('get_chatbot_assistant_revision', 'Read one published assistant revision.', { assistantId: id, revisionId: id },
    ({ assistantId, revisionId }) => request(assistant(assistantId) + '/revisions/' + segment(revisionId)));
  expose('list_chatbot_assistant_capabilities', 'List supported providers, model reasoning levels and built-in tools.', {},
    () => request('/capabilities'));
  expose('list_chatbot_assistant_resources', 'List eligible documents and tools the assistant can select.', {
    assistantId: id.optional(),
  }, query => request('/assistant-resource-options', { query }));
  expose('list_available_chatbot_assistants', 'List published assistants available for your work sessions.', list,
    query => request('/available-assistants', { query }), read);
  expose('list_chatbot_assistant_sessions', 'List your saved work sessions for an assistant.', { assistantId: id },
    ({ assistantId }) => request(assistant(assistantId) + '/sessions'), read);
  expose('start_chatbot_assistant_session', 'Create your own internal work session for a published assistant.', {
    assistantId: id, title: label.optional(),
  }, ({ assistantId, ...body }) => request(assistant(assistantId) + '/sessions', { method: 'POST', body }), write, true);
  expose('list_chatbot_session_messages', 'Read your internal assistant session history.', { sessionId: id },
    ({ sessionId }) => request(session(sessionId)), read);
  expose('send_chatbot_session_message', 'Ask the published assistant a question in your internal work session.', {
    sessionId: id, text: z.string().min(1).max(8000),
  }, ({ sessionId, ...body }) => request(session(sessionId), { method: 'POST', body }), write, true);

  expose('list_chatbot_skills', 'List organization skills and their current revisions.', list, query => request('/skills', { query }));
  expose('list_chatbot_skill_revisions', 'Read version history for a skill.', { skillId: id, ...list },
    ({ skillId, ...query }) => request(skill(skillId) + '/revisions', { query }));
  expose('create_chatbot_skill', 'Create a skill and its initial version.', skillFields,
    body => request('/skills', { method: 'POST', body }), admin, true);
  expose('update_chatbot_skill', 'Create a new skill version or change its availability.', { skillId: id, ...expected, ...optionalFields(skillFields) },
    ({ skillId, ...body }) => request(skill(skillId), { method: 'PUT', body }), admin, true);

  expose('list_chatbot_documents', 'Search accessible knowledge documents by title or file name and read their latest ingestion state.', {
    ...list, search: label.optional(), assistantId: id.optional(), accountId: id.optional(), threadId: id.optional(),
  }, query => request('/documents', { query }));
  expose('list_chatbot_document_versions', 'List uploaded versions and their ingestion and publication state.', { documentId: id, ...list },
    ({ documentId, ...query }) => request(document(documentId) + '/versions', { query }));
  expose('upload_chatbot_document', 'Ingest text, a supported public Google document, or explicit base64 file bytes up to 512 KiB. The file name must include a supported extension.', {
    documentId: id.optional(), title: z.string().min(1).max(180).optional(), assistantId: id.optional(),
    accountId: id.optional(), threadId: id.optional(), upload: source,
  }, ({ documentId, upload, ...fields }) => {
    const path = documentId ? document(documentId) + '/versions' : '/documents';
    if (upload.type === 'file') {
      const bytes = Buffer.from(upload.base64, 'base64');
      if (bytes.length > maxDocumentBytes) throw new Error('File exceeds the 512 KiB MCP limit. Upload larger files in CRM.');
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) if (value !== undefined) form.set(key, value);
      form.set('file', new Blob([new Uint8Array(bytes)]), upload.filename);
      return request(path, { method: 'POST', body: form });
    }
    return request(path, { method: 'POST', body: upload.type === 'text'
      ? { ...fields, text: upload.text } : { ...fields, url: upload.url } });
  }, admin, true);
  expose('preview_chatbot_document', 'Read parsed knowledge source chunks. For a ready version, this records the review required to publish.', {
    versionId: id, ...list,
  }, ({ versionId, ...query }) => request(version(versionId) + '/preview', { query }), admin, true);
  expose('retry_chatbot_document_ingestion', 'Retry a failed knowledge document ingestion.', { versionId: id },
    ({ versionId }) => request(version(versionId) + '/retry', { method: 'POST' }), admin, true);
  expose('publish_chatbot_document', 'Publish a reviewed document version for assistant retrieval.', {
    versionId: id, effectiveFrom: z.iso.datetime({ offset: true }).optional(), effectiveUntil: z.iso.datetime({ offset: true }).optional(),
    confirmPublish: confirm,
  }, ({ versionId, ...body }) => request(version(versionId) + '/publish', { method: 'POST', body }), admin, true, true);
  expose('revoke_chatbot_document', 'Revoke a document version and stop assistant access to it.', {
    versionId: id, confirmRevoke: confirm,
  }, ({ versionId, ...body }) => request(version(versionId) + '/revoke', { method: 'POST', body }), admin, true, true);

  expose('list_chatbot_lessons', 'List operational lessons and their review status.', { ...list, assistantId: id.optional() },
    query => request('/lessons', { query }));
  expose('create_chatbot_lesson', 'Save knowledge or feedback as a draft lesson, optionally citing a run and draft.', {
    ...lessonFields, runId: id.optional(), draftId: id.optional(),
  }, body => request('/lessons', { method: 'POST', body }), admin, true);
  expose('update_chatbot_lesson', 'Edit a draft lesson with revision checking.', { lessonId: id, ...expected, ...optionalFields(lessonFields) },
    ({ lessonId, ...body }) => request(lesson(lessonId), { method: 'PUT', body }), admin, true);
  expose('publish_chatbot_lesson', 'Approve and publish a saved lesson.', { lessonId: id, ...expected, confirmPublish: confirm },
    ({ lessonId, ...body }) => request(lesson(lessonId) + '/publish', { method: 'POST', body }), admin, true, true);
  expose('revoke_chatbot_lesson', 'Revoke a lesson so assistants can no longer use it.', { lessonId: id, ...expected, confirmRevoke: confirm },
    ({ lessonId, ...body }) => request(lesson(lessonId) + '/revoke', { method: 'POST', body }), admin, true, true);

  expose('list_chatbot_mcp_connections', 'List MCP connections and get the signed-in CRM page for credentials.', {},
    async () => ({ ...await request('/mcp-connections'), credentialsPath: '/assistants/connections' }));
  expose('configure_chatbot_mcp_connection', 'Configure an organization MCP endpoint with an allowlist and an optional existing secret reference. Supply a public HTTPS URL and, when required, a stored secret reference.', {
    connection: z.strictObject(connectionFields),
  }, ({ connection }) => request('/mcp-connections', { method: 'POST', body: connection }), admin, true);
  expose('update_chatbot_mcp_connection', 'Change or disable a saved MCP connection by revision. With a workspace token, use CRM to change its endpoint or credential, edit the tools of an active connection, or enable a connection.', {
    connectionId: id, ...expected, settings: z.strictObject(connectionFields).partial(),
  }, ({ connectionId, expectedRevision, settings }) => request(connection(connectionId), { method: 'PATCH', body: { expectedRevision, ...settings } }), admin, true);
  expose('test_chatbot_mcp_connection', 'Discover the approved tool names on the configured MCP endpoint. Optionally limit the check to an assistant draft selection.', {
    connectionId: id, assistantId: id.optional(),
  }, ({ connectionId, assistantId }) => request(connection(connectionId) + '/test', { method: 'POST', body: { assistantId } }), admin, true);

  expose('list_chatbot_bot_accounts', 'List available nick accounts, bot bindings, and runtime availability.', {}, () => request('/accounts'));
  expose('list_chatbot_bots', 'List duty bots visible to your nick account access.', {}, () => request('/bots'));
  expose('get_chatbot_bot', 'Read duty bot configuration and current revision.', { botId: id },
    ({ botId }) => request(bot(botId)));
  expose('list_chatbot_bot_options', 'List synchronized labels for selected nick accounts.', { accountIds: z.array(id).min(1).max(40) },
    ({ accountIds }) => request('/bot-options', { query: { accounts: accountIds.join(',') } }));
  expose('create_chatbot_bot', 'Create a disabled duty bot and assign it to unbound nick accounts.', { ...botFields, confirmRisk: confirm.optional() },
    body => request('/bots', { method: 'POST', body }), admin, true);
  expose('update_chatbot_bot', 'Update duty bot settings at the current revision. A workspace token can edit a paused bot in human or draft mode. Change automatic reply or friend acceptance settings in CRM. Use enable_chatbot_bot or disable_chatbot_bot to change duty state.', {
    botId: id, ...expected, ...optionalFields(botFields), confirmRisk: confirm.optional(),
  }, ({ botId, ...body }) => request(bot(botId), { method: 'PATCH', body }), admin, true);
  expose('enable_chatbot_bot', 'Start duty on the configured nick accounts with confirmRisk set to true. The bot may send replies and accept configured friend invitations.', {
    botId: id, ...expected, confirmRisk: confirm,
  }, ({ botId, ...body }) => request(bot(botId) + '/enable', { method: 'POST', body }), admin, true, true);
  expose('disable_chatbot_bot', 'Pause duty for a bot at the specified revision.', { botId: id, ...expected },
    ({ botId, ...body }) => request(bot(botId) + '/disable', { method: 'POST', body }), admin, true);
  expose('archive_chatbot_bot', 'Archive a duty bot and release its nick bindings.', { botId: id, ...expected, confirmArchive: confirm },
    ({ botId, ...body }) => request(bot(botId), { method: 'DELETE', body }), admin, true, true);
  expose('list_chatbot_bot_pending_chats', 'List pending chats a duty bot saw outside its policy.', { botId: id },
    ({ botId }) => request(bot(botId) + '/pending'));
  expose('record_chatbot_bot_feedback', 'Mark a customer run as missed or intrusive, or remove its feedback.', {
    botId: id, runId: id, conversationId: id, verdict: z.enum(['missed', 'intruded', 'revoke']),
  }, ({ botId, ...body }) => request(bot(botId) + '/feedback', { method: 'POST', body }), admin, true);
  expose('get_chatbot_quota', 'Read the daily bot and sales model quota usage.', {}, () => request('/quota'));
  expose('update_chatbot_quota', 'Set the daily bot model quota.', { botDaily: z.number().int().min(0).max(100000) },
    body => request('/quota', { method: 'PUT', body }), admin, true);
  if (!['0', 'false'].includes(process.env.MCP_CHATBOT_DRAFT_ENABLED?.trim().toLowerCase() ?? '')) {
    expose('start_chatbot_draft_trial', 'Queue a simulation of the saved assistant draft on an existing customer run. No messages, typing, CRM proposals or external MCP calls occur.', {
      botId: id, originRunId: id, ...expected, idempotencyKey,
    }, ({ botId, ...body }) => request(bot(botId) + '/draft-replay-operations', { method: 'POST', body }), admin, true);
  }
  expose('get_chatbot_draft_trial', 'Poll your versioned assistant draft trial or read its result.', { operationId: id },
    ({ operationId }) => request('/draft-replay-operations/' + segment(operationId)));
  expose('get_chatbot_draft_trial_trace', 'Read your draft trial trace. Explicitly opt in to current source references, excerpts or model I/O metadata.', {
    runId: id, includeSources: z.boolean().optional(), includeContent: z.boolean().optional(), includeIO: z.boolean().optional(),
    stepLimit: z.number().int().min(1).max(50).optional(), stepCursor: z.string().regex(/^\d{1,18}$/).optional(),
    sourceLimit: z.number().int().min(1).max(50).optional(), sourceCursor: z.string().regex(/^\d{1,18}:\d{1,18}$/).optional(),
  }, ({ runId, ...query }) => request('/draft-replay-runs/' + segment(runId) + '/trace', { query }));

  expose('get_chatbot_thread_control', 'Read human/bot mode, current control epoch and unresolved delivery for a conversation.', {
    conversationId: id,
  }, ({ conversationId }) => request(thread(conversationId) + '/control'), read);
  expose('update_chatbot_thread_control', 'Change conversation mode. Use null to inherit the bot mode, which may allow automatic replies.', {
    conversationId: id, ...epoch, mode: mode.nullable(), confirmRisk: confirm,
  }, ({ conversationId, ...body }) => request(thread(conversationId) + '/control', { method: 'PATCH', body }), write, true);
  expose('list_chatbot_thread_drafts', 'List available reply drafts for a conversation.', { conversationId: id },
    ({ conversationId }) => request(thread(conversationId) + '/drafts'), read);
  expose('approve_chatbot_reply_draft', 'Approve the exact preview of a draft and queue its ordered Zalo messages and optional reaction after operator confirmation.', {
    draftId: id, ...expected, ...epoch, replyPlan: replyPlan.optional(), text: z.string().min(1).max(10000).optional(), confirmSend: confirm,
  }, ({ draftId, ...body }) => request(draft(draftId) + '/approve', { method: 'POST', body }), write, true, true);
  expose('dismiss_chatbot_reply_draft', 'Dismiss a saved reply draft at its current revision and epoch.', { draftId: id, ...expected, ...epoch },
    ({ draftId, ...body }) => request(draft(draftId) + '/dismiss', { method: 'POST', body }), write, true);
  expose('list_chatbot_assistance', 'List scoped staff handoff and friend invitation proposals and approval availability.', {
    accountId: id.optional(), conversationId: id.optional(), ...list,
  }, query => request('/assistance', { query }), read);
  expose('approve_chatbot_assistance', 'Approve the queued Zalo staff handoff or friend invitation after explicit operator confirmation.', {
    assistanceId: id, accountId: id, confirmSend: confirm,
  }, ({ assistanceId, ...body }) => request('/assistance/' + segment(assistanceId) + '/approve', { method: 'POST', body }), write, true, true);
  expose('list_chatbot_crm_proposals', 'List proposed CRM actions from a visible run and their current approval status.', {
    runId: id,
  }, ({ runId }) => request('/runs/' + segment(runId) + '/proposals'), read);
  expose('approve_chatbot_crm_proposal', 'Execute a proposed CRM note or appointment after confirming its exact recorded fields.', {
    runId: id, operationId: id, confirm,
    expected: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,59}$/), z.string().max(10000)),
  }, ({ runId, operationId, ...body }) =>
    request('/runs/' + segment(runId) + '/operations/' + segment(operationId) + '/approve', { method: 'POST', body }), write, true, true);
  expose('reconcile_chatbot_delivery', 'Resolve one uncertain action. Confirm text with a matching message receipt. Verify a reaction directly on the target and record what was checked in the note. Choose not_sent if the action did not occur.', {
    deliveryId: id, outcome: z.enum(['confirmed', 'not_sent']), messageId: id.optional(),
    note: z.string().min(1).max(1000), confirmReconcile: confirm,
  }, ({ deliveryId, ...body }) => request('/deliveries/' + segment(deliveryId) + '/reconcile', { method: 'POST', body }), write, true, true);
}
