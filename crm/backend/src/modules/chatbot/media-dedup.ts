import type { ReplyMedia } from './reply-behavior.js';
import { Prisma } from '@prisma/client';
import type { Db } from './store.js';
import { isEnabledByDefault } from '../../config/features.js';

export function mediaEnabled() {
  return isEnabledByDefault(process.env.CHATBOT_MEDIA_ENABLED);
}

export function mediaCanDispatch(approved: boolean, purposes: readonly string[], media: readonly ReplyMedia[]) {
  return mediaEnabled() && (approved || (isEnabledByDefault(process.env.CHATBOT_MEDIA_AUTO_ENABLED) &&
    media.every(item => purposes.includes(item.purpose))));
}

export type MediaBlock = {
  item: ReplyMedia;
  status: string;
  triggerIds: string[];
  recent: boolean;
};

const confirmedManual = Prisma.sql`e.event_type IN ('sent_chat','sent_album')
  AND e.meta->'confirmedMedia'='true'::jsonb AND e.meta->>'originalHash' IS NOT NULL`;

export async function readMediaBlocks(db: Db, org: string, conversation: string, excludeRun?: string) {
  return db.$queryRaw<MediaBlock[]>`
    SELECT media.item, d.status, d.trigger_ids AS "triggerIds", d.updated_at >= now()-interval '24 hours' AS recent
    FROM chatbot_deliveries d CROSS JOIN LATERAL jsonb_array_elements(d.media_payload)
      WITH ORDINALITY media(item,position)
    WHERE d.org_id=${org} AND d.thread_id=${conversation} AND d.media_payload IS NOT NULL
      AND d.run_id IS DISTINCT FROM ${excludeRun ?? null}
      AND d.status IN ('queued','dispatching','unknown','accepted','delivered','read','partial')
      AND NOT (d.status='partial' AND COALESCE(d.media_receipt->'missingIndexes' @> jsonb_build_array(media.position-1),false))
    UNION ALL
    SELECT jsonb_build_object('assetId', e.media_asset_id, 'hash', e.meta->>'originalHash'),
      'accepted', ARRAY[]::text[], e.created_at >= now()-interval '24 hours'
    FROM media_usage_events e
    WHERE e.org_id=${org} AND e.conversation_id=${conversation} AND ${confirmedManual}
  `;
}

export async function manualMediaSentSince(db: Db, org: string, conversation: string, since: Date, items: readonly ReplyMedia[]) {
  const ids = items.map(item => item.assetId), hashes = items.map(item => item.hash);
  const [row] = await db.$queryRaw<{ sent: boolean }[]>`SELECT EXISTS(
    SELECT 1 FROM media_usage_events e WHERE e.org_id=${org} AND e.conversation_id=${conversation}
      AND e.created_at>=${since} AND ${confirmedManual}
      AND (e.media_asset_id=ANY(${ids}::text[]) OR e.meta->>'originalHash'=ANY(${hashes}::text[]))
  ) AS sent`;
  return row.sent;
}

export function mediaBlocked(item: ReplyMedia, blocks: readonly MediaBlock[], triggers: readonly string[]) {
  return blocks.some(block => {
    const prior = block.item;
    const sameContent = prior.hash === item.hash || (prior.assetId === item.assetId && prior.version === item.version);
    const pending = ['queued','dispatching','unknown'].includes(block.status);
    if (pending && prior.assetId === item.assetId) return true;
    if (sameContent && (pending || !item.resend || block.triggerIds.some(id => triggers.includes(id)))) return true;
    return !item.resend && (pending || block.recent) &&
      (prior.scopeKey ?? prior.subject) === (item.scopeKey ?? item.subject) && prior.purpose === item.purpose;
  });
}
