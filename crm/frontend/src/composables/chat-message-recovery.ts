import type { Message } from './use-chat';

type MessagePage = { messages: Message[]; nextBeforeMessageId?: string | null };
const EDIT_FIELDS = ['content', 'originalContent', 'editedAt'] as const;
const REACTION_FIELDS = ['reactions', 'reactionDetails'] as const;

function newerTime(candidate?: string | null, previous?: string | null): boolean {
  return !!candidate && (!previous || Date.parse(candidate) >= Date.parse(previous));
}

/** Read backwards until the new history connects to the thread already loaded. */
export async function recoverMessagePages(
  fetchPage: (before?: string) => Promise<MessagePage>,
  knownIds: ReadonlySet<string> | undefined,
  signal?: AbortSignal,
): Promise<Message[]> {
  const recovered: Message[] = [];
  let before: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await fetchPage(before);
    signal?.throwIfAborted();
    recovered.push(...page.messages);
    if (!knownIds || page.messages.some(message => knownIds.has(message.id))) break;
    if (page.nextBeforeMessageId === before) break;
    before = page.nextBeforeMessageId ?? undefined;
  } while (before);
  return recovered;
}

export function reconcileMessages(
  incoming: Message[],
  current: Message[],
  beforeRequest: ReadonlyMap<string, Message>,
): Message[] {
  const merged = new Map(incoming.map(message => [message.id, message]));
  for (const live of current) {
    const fresh = merged.get(live.id);
    if (!fresh) {
      merged.set(live.id, live);
      continue;
    }
    // The HTTP response carries the current privacy decision. Keep protected fields
    // from it even if a socket update arrived while the request was in flight.
    if (fresh.redacted || live.redacted) continue;
    const before = beforeRequest.get(live.id);
    if (!before) continue;
    const updated = { ...fresh };
    for (const field of EDIT_FIELDS) {
      if (!Object.is(before[field], live[field])
        && (!fresh.editedAt || newerTime(live.editedAt, fresh.editedAt))) {
        Object.assign(updated, { [field]: live[field] });
      }
    }
    if (!before.isDeleted && live.isDeleted) updated.isDeleted = true;
    if (before.deliveredAt !== live.deliveredAt && newerTime(live.deliveredAt, fresh.deliveredAt)) {
      updated.deliveredAt = live.deliveredAt;
    }
    if (before.seenAt !== live.seenAt && newerTime(live.seenAt, fresh.seenAt)) {
      updated.seenAt = live.seenAt;
    }
    for (const field of REACTION_FIELDS) {
      if (!Object.is(before[field], live[field])) Object.assign(updated, { [field]: live[field] });
    }
    merged.set(live.id, updated);
  }
  return [...merged.values()];
}
