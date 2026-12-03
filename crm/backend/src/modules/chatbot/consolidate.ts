import { chatbotSchemaReady } from './schema-readiness.js';
import { createHash } from 'node:crypto';
import { tenantTransaction } from '../../shared/database/prisma-client.js';
import type { Db } from './store.js';

export function resolveMergedConversation(orgId: string, accountId: string, externalId: string) {
  return tenantTransaction(async (tx) => {
    if (!(await chatbotSchemaReady(tx))) return null;
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT c.id FROM chatbot_conversation_aliases a
      JOIN conversations c ON c.id=a.conversation_id AND c.org_id=a.org_id AND c.zalo_account_id=a.account_id
      WHERE a.org_id=${orgId} AND a.account_id=${accountId} AND a.external_id=${externalId} AND c.deleted_at IS NULL`;
    return row?.id ?? null;
  });
}
type Conv = { id: string; org: string; account: string; external: string; contact: string; group: boolean };
type Duplicate = { id: string; target: string; content: string | null; deleted: boolean };
// Called inside the message move transaction, before deleting a duplicate identity.
export async function consolidateBotReferences(tx: Db, from: string, to: string) {
  const conv = await tx.$queryRaw<
    Conv[]
  >`SELECT id,org_id org,zalo_account_id account,external_thread_id external,
    contact_id contact,("threadType"<>'user' OR is_virtual OR deleted_at IS NOT NULL) AS "group" FROM conversations
    WHERE id IN (${from},${to}) ORDER BY id FOR UPDATE`;
  const src = conv.find((c) => c.id === from),
    dst = conv.find((c) => c.id === to);
  if (
    !src ||
    !dst ||
    src.group ||
    dst.group ||
    !src.contact ||
    src.contact !== dst.contact ||
    src.org !== dst.org ||
    src.account !== dst.account
  )
    throw new Error('Conversation merge scope changed');
  const { org, account } = src;
  const duplicates = await tx.$queryRaw<
    Duplicate[]
  >`SELECT m.id,t.id target,m.content,m.is_deleted deleted FROM messages m JOIN messages t
    ON t.conversation_id=${to} AND (t.zalo_msg_id=m.zalo_msg_id OR t.client_echo_id=m.client_echo_id)
    WHERE m.conversation_id=${from} ORDER BY m.id,t.id`;
  if (new Set(duplicates.map((d) => d.id)).size !== duplicates.length)
    throw new Error('Conflicting canonical message identities');

  if (!(await chatbotSchemaReady(tx))) {
    // A partially installed catalog may already own evidence with cascading foreign keys.
    const [catalog] = await tx.$queryRaw<{ installed: boolean }[]>`
      SELECT to_regclass('chatbot_assistants') IS NOT NULL AS installed`;
    if (catalog.installed) throw new Error('Conversation merge awaits chatbot migration');
    return duplicates.map((d) => d.id);
  }
  const threads = await tx.$queryRaw<
    { id: string; conversation: string }[]
  >`SELECT id,conversation_id conversation FROM chatbot_threads
    WHERE org_id=${org} AND account_id=${account} AND conversation_id IN (${from},${to}) ORDER BY id FOR UPDATE`;
  const [busy] = await tx.$queryRaw<{ busy: boolean }[]>`SELECT
    EXISTS(SELECT 1 FROM chatbot_deliveries WHERE org_id=${org} AND thread_id IN (${from},${to}) AND status IN ('dispatching','unknown')) OR
    EXISTS(SELECT 1 FROM chatbot_assistance WHERE org_id=${org} AND conversation_id IN (${from},${to}) AND status IN ('dispatching','unknown')) OR
    EXISTS(SELECT 1 FROM chatbot_operations op JOIN chatbot_runs r ON r.org_id=op.org_id AND r.id=op.run_id
      WHERE r.org_id=${org} AND r.thread_id IN (${from},${to}) AND op.status IN ('dispatching','unknown')) AS busy`;
  if (busy.busy) throw new Error('Conversation merge awaits dispatch reconciliation');

  await tx.$executeRaw`UPDATE chatbot_conversation_aliases SET conversation_id=${to}
    WHERE org_id=${org} AND account_id=${account} AND conversation_id=${from}`;
  if (src.external)
    await tx.$executeRaw`INSERT INTO chatbot_conversation_aliases(org_id,account_id,original_id,external_id,conversation_id)
    VALUES(${org},${account},${from},${src.external},${to})`;
  for (const d of duplicates) {
    const hash =
      d.deleted || d.content === null ? null : createHash('sha256').update(d.content).digest('hex');
    await tx.$executeRaw`UPDATE chatbot_message_aliases SET message_id=${d.target},
      source_hash=CASE WHEN source_hash=${hash} THEN source_hash ELSE NULL END WHERE org_id=${org} AND account_id=${account} AND message_id=${d.id}`;
    await tx.$executeRaw`INSERT INTO chatbot_message_aliases(org_id,account_id,original_id,message_id,source_hash)
      VALUES(${org},${account},${d.id},${d.target},${hash})`;
    // Duplicate message deletion cascades its reactions. Keep the observed state under the canonical message.
    await tx.$executeRaw`INSERT INTO message_reactions(id,message_id,reactor_id,reactor_source,reactor_name,emoji,created_at)
      SELECT gen_random_uuid()::text,${d.target},reactor_id,reactor_source,reactor_name,emoji,created_at
      FROM message_reactions WHERE message_id=${d.id}
      ON CONFLICT(message_id,reactor_id,emoji) DO NOTHING`;
    await tx.$executeRaw`UPDATE chatbot_deliveries SET target_message_id=${d.target},
      trigger_ids=array_replace(trigger_ids,${d.id},${d.target}) WHERE org_id=${org} AND account_id=${account} AND target_message_id=${d.id}`;
    await tx.$executeRaw`UPDATE chatbot_deliveries SET message_id=${d.target} WHERE org_id=${org} AND account_id=${account} AND message_id=${d.id}`;
    await tx.$executeRaw`UPDATE chatbot_deliveries d0 SET media_receipt=jsonb_set(media_receipt,'{items}',(
        SELECT jsonb_agg(CASE WHEN item->>'messageId'=${d.id}
          THEN item || jsonb_build_object('messageId',${d.target}::text) ELSE item END ORDER BY position)
        FROM jsonb_array_elements(d0.media_receipt->'items') WITH ORDINALITY items(item,position)
      ))
      WHERE d0.org_id=${org} AND d0.account_id=${account}
        AND d0.thread_id IN (${from},${to})
        AND d0.media_receipt->'items' @> jsonb_build_array(jsonb_build_object('messageId',${d.id}::text))`;
  }
  await tx.$executeRaw`UPDATE chatbot_runs SET original_thread_id=coalesce(original_thread_id,thread_id),thread_id=${to}
    WHERE org_id=${org} AND account_id=${account} AND thread_id=${from}`;
  await tx.$executeRaw`UPDATE chatbot_documents SET original_thread_id=coalesce(original_thread_id,thread_id),thread_id=${to}
    WHERE org_id=${org} AND account_id=${account} AND thread_id=${from}`;
  await tx.$executeRaw`UPDATE chatbot_lessons SET original_thread_id=coalesce(original_thread_id,thread_id),thread_id=${to}
    WHERE org_id=${org} AND account_id=${account} AND thread_id=${from}`;
  await tx.$executeRaw`UPDATE chatbot_drafts SET conversation_id=${to},status=CASE WHEN status='draft' THEN 'stale' ELSE status END,revision=revision+1
    WHERE org_id=${org} AND account_id=${account} AND conversation_id IN (${from},${to})`;
  await tx.$executeRaw`UPDATE chatbot_deliveries SET thread_id=${to},reason=CASE WHEN status='queued' THEN 'conversation_merged' ELSE reason END,
    status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,
    updated_at=CASE WHEN status='queued' THEN now() ELSE updated_at END
    WHERE org_id=${org} AND account_id=${account} AND thread_id IN (${from},${to})`;
  await tx.$executeRaw`UPDATE chatbot_assistance SET conversation_id=${to},status=CASE WHEN status IN ('proposed','queued','pending') THEN 'cancelled' ELSE status END,
    open=false,updated_at=now() WHERE org_id=${org} AND account_id=${account} AND conversation_id IN (${from},${to})`;
  // Reviewed cases remain attached to their original audience. Do not teach the destination policy implicitly.
  await tx.$executeRaw`UPDATE chatbot_threads SET epoch=epoch+1,claim=NULL,lease_until=NULL,ready_at=NULL,batch_started_at=NULL
    WHERE org_id=${org} AND account_id=${account} AND conversation_id IN (${from},${to})`;
  for (const t of threads)
    await tx.$executeRaw`UPDATE chatbot_ingress SET covered=true WHERE org_id=${org} AND thread_id=${t.id} AND NOT covered`;
  const old = threads.find((t) => t.conversation === from);
  if (old) {
    const [canonical] = await tx.$queryRaw<
      { id: string }[]
    >`INSERT INTO chatbot_threads(org_id,account_id,external_id,conversation_id)
      VALUES(${org},${account},${dst.external},${to}) ON CONFLICT(conversation_id) DO UPDATE SET conversation_id=excluded.conversation_id
      WHERE chatbot_threads.org_id=excluded.org_id AND chatbot_threads.account_id=excluded.account_id RETURNING id`;
    if (!canonical) throw new Error('Chatbot canonical thread unavailable');
    const key = canonical.id;
    await tx.$executeRaw`UPDATE chatbot_threads t SET mode_override=CASE WHEN s.mode_override='human' OR t.mode_override='human' THEN 'human'
      WHEN s.mode_override='draft' AND t.mode_override IS DISTINCT FROM 'human' THEN 'draft' ELSE t.mode_override END,
      hold_until=greatest(s.hold_until,t.hold_until),hold_kind=CASE WHEN s.hold_until>coalesce(t.hold_until,'-infinity') THEN s.hold_kind ELSE t.hold_kind END
      FROM chatbot_threads s WHERE t.org_id=${org} AND t.id=${key} AND s.org_id=t.org_id AND s.id=${old.id}`;
    await tx.$executeRaw`UPDATE chatbot_threads SET redirect_id=${key} WHERE org_id=${org} AND account_id=${account}
      AND (id=${old.id} OR redirect_id=${old.id})`;
    await tx.$executeRaw`INSERT INTO chatbot_manual_sends(org_id,thread_id,client_key,created_at)
      SELECT org_id,${key},client_key,created_at FROM chatbot_manual_sends WHERE org_id=${org} AND thread_id=${old.id} ON CONFLICT DO NOTHING`;
    // Covered aliases also deduplicate redelivered events under the canonical thread.
    await tx.$executeRaw`INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata,covered,observed_at)
      SELECT i.org_id,${key},i.bot_id,coalesce(m.message_id,i.message_id),i.remote_id,i.bot_revision,i.metadata,true,i.observed_at
      FROM chatbot_ingress i LEFT JOIN chatbot_message_aliases m ON m.org_id=i.org_id AND m.account_id=${account} AND m.original_id=i.message_id
      WHERE i.org_id=${org} AND i.thread_id=${old.id} ON CONFLICT(thread_id,remote_id) DO NOTHING`;
  }
  return duplicates.map((d) => d.id);
}
