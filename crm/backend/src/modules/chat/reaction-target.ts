// Frontend reaction key → Zalo zca-js Reactions enum string code.
// Reactions enum (zca-js): HEART="/-heart", LIKE="/-strong", HAHA=":>",
// WOW=":o", CRY=":-((", ANGRY=":-h", ...
const REACTION_MAP: Record<string, string> = {
  heart: '/-heart',
  like: '/-strong',
  haha: ':>',
  wow: ':o',
  sad: ':-((',
  angry: ':-h',
};
// Reverse map cho Socket.io broadcast (display emoji) + DB lưu emoji thân thiện

const REACTION_DISPLAY: Record<string, string> = {
  heart: '❤️',
  like: '👍',
  haha: '😆',
  wow: '😮',
  sad: '😭',
  angry: '😡',
};

export function mapReaction(r: string): string {
  return REACTION_MAP[r.toLowerCase()] ?? r;
}
export function reactionDisplay(r: string): string {
  return REACTION_DISPLAY[r.toLowerCase()] ?? r;
}

export function reactionDestination(msgId: string, cliMsgId: string | null, threadId: string, type: 0 | 1) {
  return { data: { msgId, cliMsgId: cliMsgId ?? msgId }, threadId, type };
}

// zca-js 2.1.2 serializes these two identifiers through parseInt and JSON.stringify.
export function canAddressReaction(msgId: string | null, cliMsgId: string | null) {
  const exact = (id: string | null) => !!id && /^[1-9]\d*$/.test(id) && JSON.stringify(Number(id)) === id;
  return exact(msgId) && exact(cliMsgId ?? msgId);
}
