import { canAddressReaction } from '../../chat/reaction-target.js';
import { createHash } from 'node:crypto';

export const maxRunInputs = 40;
export type InputRow = {
  id: string;
  content: string | null;
  senderType?: string;
  isDeleted: boolean;
  zaloMsgId?: string | null;
  zaloCliMsgId?: string | null;
  senderUid?: string | null;
  quote?: unknown;
  quoteOwner?: string | null;
};
export type Pin = {
  id: string;
  hash: string | null;
  senderType: string;
  speaker?: string;
  quotedSpeaker?: string;
  canReact?: boolean;
};
export function pinMessages(rows: InputRow[]): Pin[] {
  const speakers = new Map<string, string>();
  for (const row of rows) if (row.senderUid && row.senderType === 'self') speakers.set(row.senderUid, 'staff');
  let count = 0;
  const label = (id: string) => {
    if (!speakers.has(id)) speakers.set(id, 'p' + ++count);
    return speakers.get(id)!;
  };
  return rows.map((row) => {
    const quote = row.quote && typeof row.quote === 'object' ? (row.quote as Record<string, unknown>) : {};
    const owner = row.quoteOwner ?? quote.ownerId ?? quote.owner;
    return {
      id: row.id,
      hash: row.isDeleted || row.content === null ? null : digest(row.content),
      senderType: row.senderType ?? 'contact',
      canReact: canAddressReaction(row.zaloMsgId ?? null, row.zaloCliMsgId ?? null),
      speaker: row.senderType === 'self' ? 'staff' : row.senderUid ? label(row.senderUid) : 'unknown',
      ...(typeof owner === 'string' && owner ? { quotedSpeaker: label(owner) } : {}),
    };
  });
}
export const messageDigest = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = messageDigest;
export function resolvePinned(pins: Pin[], rows: InputRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const limit = Math.min(2200, Math.floor(24000 / Math.max(1, pins.length)));
  return pins.map((pin) => {
    const row = byId.get(pin.id);
    const content =
      row && !row.isDeleted && row.content !== null && digest(row.content) === pin.hash
        ? row.content.slice(0, limit)
        : null;
    return {
      id: pin.id,
      ...(pin.hash ? { hash: pin.hash } : {}),
      senderType: pin.senderType,
      speaker: pin.speaker,
      quotedSpeaker: pin.quotedSpeaker,
      canReact:
        !!row &&
        !row.isDeleted &&
        pin.canReact !== false &&
        canAddressReaction(row.zaloMsgId ?? null, row.zaloCliMsgId ?? null),
      content,
    };
  });
}

export function replyTurnData(
  lines: ReturnType<typeof resolvePinned>,
  triggerIds: string[],
  group: boolean | undefined,
  simulationText?: string,
) {
  const byId = new Map(lines.map((line) => [line.id, line]));
  const current = new Set(triggerIds);
  const targets = new Map<string, string>();
  const speaker = byId.get(triggerIds[0])?.speaker;
  const triggers = triggerIds.map((id, index) => {
    const line = byId.get(id);
    if (!line || line.content === null || line.senderType !== 'contact') throw new Error('input_unavailable');
    const ref = 'm' + (index + 1);
    const sameSpeaker = speaker && speaker !== 'unknown' && line.speaker === speaker;
    if (line.canReact && (sameSpeaker || (group === false && (!speaker || speaker === 'unknown'))))
      targets.set(ref, id);
    return { ref, speaker: line.speaker ?? 'unknown', quotedSpeaker: line.quotedSpeaker, content: line.content };
  });
  if (!triggers.length && simulationText) {
    triggers.push({ ref: 'm1', speaker: 'preview', quotedSpeaker: undefined, content: simulationText });
    targets.set('m1', 'simulation:m1');
  }
  const history = lines
    .filter((line) => !current.has(line.id))
    .map(({ senderType, speaker, quotedSpeaker, content }) => ({
      senderType,
      speaker: speaker ?? 'unknown',
      quotedSpeaker,
      content,
    }));
  const preceding = history.filter(line => group === false ||
    (speaker && speaker !== 'unknown' && (line.speaker === speaker || line.quotedSpeaker === speaker)));
  const retrieval = [...preceding.slice(-3).map(line => line.content), ...triggers.map(line => line.content)]
    .filter(Boolean).join('\n').slice(-800);
  const previous = history.at(-1);
  const precedingOffer = triggerIds.length && previous?.senderType === 'self' &&
    (group === false || (speaker && speaker !== 'unknown' && previous.quotedSpeaker === speaker &&
      triggers.every(trigger => trigger.speaker === speaker)))
    ? previous.content ?? undefined : undefined;
  const active = triggers.at(-1)?.speaker;
  const own = (sender?: string) => group === false || (!!active && active !== 'unknown' && sender === active);
  const mediaHistory = lines.filter(line =>
    !current.has(line.id) && line.senderType === 'contact' && own(line.speaker) && line.content !== null,
  ).slice(-8).map((line, index) => ({ id: line.id, ref: 'h' + (index + 1), speaker: line.speaker ?? 'unknown',
    content: line.content!, hash: line.hash ?? digest(line.content!) }));
  const mediaTriggers = triggers.flatMap((trigger, index) => {
    const id = triggerIds[index] ?? 'simulation:m1';
    return own(trigger.speaker) ? [{ id, ref: trigger.ref, speaker: trigger.speaker,
      content: trigger.content, hash: byId.get(id)?.hash ?? digest(trigger.content) }] : [];
  });
  const previousId = lines.filter(line => !current.has(line.id)).at(-1)?.id;
  const mediaOffer = precedingOffer && previousId ? { id: previousId, speaker: 'staff', content: precedingOffer } : undefined;
  return { targets, retrieval, precedingOffer, mediaHistory, mediaTriggers, mediaOffer, mediaGroup: group === true, storedMediaTextOnly: undefined as boolean | undefined,
    data: { history, triggers, reactionTargets: [...targets.keys()] } };
}
