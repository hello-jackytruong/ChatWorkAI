import { humanAction, loadBot, readThread, type Db } from './store.js';

/** Called with the thread locked after resolving the SDK attempt by its exact remote ID. */
export async function settleSelfEchoes(db: Db, org: string, conversation: string) {
  const t = await readThread(db, org, conversation, true);
  if (!t) return;
  const changed =
    await db.$executeRaw`UPDATE messages m SET sent_via='unattributed_self',
    metadata=coalesce(m.metadata,'{}'::jsonb)-'chatbotPending' WHERE m.conversation_id=${conversation}
    AND m.sent_via='pending' AND m.sender_type='self' AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries d
      WHERE d.org_id=${org} AND d.thread_id=${conversation} AND d.status IN ('dispatching','unknown')
      AND (m.metadata->>'chatbotPending'=d.attempt_id OR
        (m.metadata->>'chatbotPending' IS NULL AND d.action_type='text')))`;
  if (!changed) return;
  const bot = await loadBot(db, org, t.botId);
  await humanAction(db, t, 'observed_manual', bot?.config.holdMinutes ?? 10, null);
}
