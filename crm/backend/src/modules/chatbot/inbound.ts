import { mediaPreference } from './media-preference.js';
import { personalZaloEvent, type ChannelEvent } from './channel.js';
import type { IncomingMessage } from '../chat/message-handler.js';
import { binding, humanAction, invalidate, readThread, runtimeOn, threadFor, type Db } from './store.js';
import { observeMediaEcho } from './media-echo.js';

export async function observeMessage(
  tx: Db,
  org: string,
  conversation: string,
  messageId: string,
  event: IncomingMessage,
) {
  const normalized = personalZaloEvent(event);
  if (normalized) return observeChannelEvent(tx, org, conversation, messageId, normalized);
}

export async function observeChannelEvent(
  tx: Db,
  org: string,
  conversation: string,
  messageId: string,
  event: ChannelEvent,
) {
  if (event.self && (event.contentType === 'image' || event.contentType === 'file')) {
    await readThread(tx, org, conversation, true);
    if (await observeMediaEcho(tx, org, conversation, messageId, event)) return;
  }
  if (!runtimeOn()) return;
  if (event.kind === 'zalo_personal' && !event.self && !event.group &&
      Date.now() - event.sentAt <= 180000 && /^#CRM-/i.test(event.content.trim())) {
    const { receiveStaffAnswer } = await import('./assistance.js');
    if (
      await receiveStaffAnswer(
        tx,
        org,
        event.accountId,
        event.threadId,
        event.senderId,
        event.content,
        event.remoteId,
      )
    )
      return;
  }
  const bot = await binding(tx, org, event.accountId, { chatId: event.threadId, group: event.group });
  if (!bot?.enabled || event.sentAt < (bot.enabledAt?.getTime() ?? 0) || Date.now() - event.sentAt > 180000)
    return;
  const threadId = await threadFor(tx, org, event.accountId, conversation, event.threadId);
  const thread = await readThread(tx, org, conversation, true);
  if (!thread) return;
  if (event.self) {
    const [echo] = !event.contentType || event.contentType === 'text' ? await tx.$queryRaw<
      { status: string }[]
    >`SELECT status FROM chatbot_deliveries WHERE org_id=${org} AND chat_thread_id=${threadId}
      AND action_type='text' AND (remote_id=${event.remoteId} OR (status IN ('dispatching','unknown') AND text=${event.content})) ORDER BY (remote_id IS NOT DISTINCT FROM ${event.remoteId}) DESC LIMIT 1` : [];
    if (echo) {
      if (echo.status === 'dispatching' || echo.status === 'unknown')
        await tx.$executeRaw`UPDATE messages SET sent_via='pending',metadata='{}'::jsonb WHERE id=${messageId} AND conversation_id=${conversation} AND sent_via='user_native'`;
      return;
    }
    const newlyObserved = await tx.$executeRaw`UPDATE messages
      SET metadata=coalesce(metadata,'{}'::jsonb)||'{"chatbotManualObserved":true}'::jsonb
      WHERE id=${messageId} AND conversation_id=${conversation} AND sent_via='user_native'
        AND NOT coalesce(metadata?'chatbotManualObserved',false)`;
    if (newlyObserved) await humanAction(tx, thread, 'observed_manual', bot.config.holdMinutes ?? 10, null);
    return;
  }
  const preference = !event.contentType || event.contentType === 'text' ? mediaPreference(event.content) : undefined;
  const meta = {
    senderId: event.senderId,
    group: event.group,
    name: event.name,
    mentionIds: event.mentionIds,
    quoteOwner: event.quoteOwner,
    ...(event.quoteRemoteId && { quoteRemoteId: event.quoteRemoteId }),
    ...(preference !== undefined && { mediaTextOnly: preference }),
  };
  const inserted =
    await tx.$executeRaw`INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata)
    VALUES(${org},${threadId},${bot.id},${messageId},${event.remoteId},${bot.revision},${JSON.stringify(meta)}::jsonb)
    ON CONFLICT(thread_id,remote_id) DO NOTHING`;
  if (!inserted) return;
  await invalidate(tx, org, threadId);
  const exception = bot.config.exceptions.find(
    (r) => r.accountId === event.accountId && r.chatId === event.threadId,
  );
  const wait = event.group ? 0 : (exception?.waitSeconds ?? bot.config.waitSeconds ?? 5);
  await tx.$executeRaw`UPDATE chatbot_threads SET epoch=epoch+1,claim=NULL,lease_until=NULL,batch_started_at=coalesce(batch_started_at,now()),
    ready_at=least(now()+make_interval(secs=>${wait}::int),coalesce(batch_started_at,now())+interval '1 minute') WHERE id=${threadId} AND org_id=${org}`;
  return { org, account: event.accountId, wait };
}

export async function recallInputs(tx: Db, org: string, conversation: string, ids: string[]) {
  if (!ids.length || !runtimeOn()) return;
  const thread = await readThread(tx, org, conversation, true);
  if (!thread) return;
  const affected =
    await tx.$executeRaw`UPDATE chatbot_ingress SET covered=true WHERE org_id=${org} AND thread_id=${thread.id} AND message_id=ANY(${ids}::text[])`;
  if (!affected) return;
  await invalidate(tx, org, thread.id);
  await tx.$executeRaw`UPDATE chatbot_threads SET epoch=epoch+1,claim=NULL,lease_until=NULL,ready_at=now() WHERE org_id=${org} AND id=${thread.id}`;
}
