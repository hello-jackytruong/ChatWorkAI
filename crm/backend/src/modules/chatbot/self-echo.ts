import { humanAction, loadBot, readThread, type Db } from './store.js';

/** Called with the thread locked after resolving the SDK attempt by its exact remote ID. */
export async function settleSelfEchoes(db: Db, org: string, conversation: string) {
  const t = await readThread(db, org, conversation, true);
  if (!t) return;
  const changed =
    await db.$executeRaw`UPDATE messages SET sent_via='unattributed_self' WHERE conversation_id=${conversation}
    AND sent_via='pending' AND sender_type='self' AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries
      WHERE org_id=${org} AND thread_id=${conversation} AND action_type='text' AND status IN ('dispatching','unknown'))`;
  if (!changed) return;
  const bot = await loadBot(db, org, t.botId);
  await humanAction(db, t, 'observed_manual', bot?.config.holdMinutes ?? 10, null);
}
