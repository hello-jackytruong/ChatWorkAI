import { getGroupRoster } from '../zalo/group-roster.js';

type Span = { uid: string; pos: number; len: number };
type Conversation = { threadType: string; zaloAccountId: string; externalThreadId: string | null };
type Validation = { spans?: Span[]; error?: never } | { error: string; status: number; code: string };

export async function validateGroupMentions(orgId: string, conversation: Conversation, text: string, raw: unknown): Promise<Validation> {
  if (raw === undefined || (Array.isArray(raw) && !raw.length)) return {};
  const { threadType, externalThreadId, zaloAccountId } = conversation;
  const invalid = { error: 'Thông tin tag thành viên không hợp lệ.', status: 400, code: 'INVALID_MENTIONS' };
  if (threadType !== 'group' || !externalThreadId || !Array.isArray(raw) || raw.length > 50) return invalid;
  const spans: Span[] = [];
  let previousEnd = 0;
  for (const item of raw) {
    const { pos, len, uid } = item ?? {};
    if (typeof uid !== 'string' || !/^(?:-1|\d{1,30})$/.test(uid)) return invalid;
    if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(len)) return invalid;
    const end = pos + len;
    if (len < 2 || pos < previousEnd || end > text.length || text[pos] !== '@') return invalid;
    if (uid === '-1' && text.slice(pos, end).toLowerCase() !== '@all') return invalid;
    spans.push({ uid, pos, len });
    previousEnd = end;
  }
  const memberMentions = spans.filter(span => span.uid !== '-1');
  if (!memberMentions.length) return { spans };

  const unavailable = { error: 'Chưa xác minh được thành viên nhóm. Vui lòng thử lại.', status: 503, code: 'ROSTER_UNAVAILABLE' };
  try {
    const { status, members } = await getGroupRoster(orgId, zaloAccountId, externalThreadId, { memberUids: memberMentions.map(span => span.uid) });
    if (status !== 'complete' && status !== 'partial') return unavailable;
    const verifiedUids = new Set(members.filter(member => member.verified).map(member => member.uid));
    if (memberMentions.every(span => verifiedUids.has(span.uid))) return { spans };
    if (status === 'complete') {
      return { error: 'Người được tag không còn trong nhóm.', status: 422, code: 'NOT_GROUP_MEMBER' };
    }
    return unavailable;
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 403) {
      return { error: 'Không có quyền xem danh sách nhóm.', status: 403, code: 'ROSTER_FORBIDDEN' };
    }
    return unavailable;
  }
}

export const storedMentions = (spans?: Span[]) => spans?.map(m => ({ ...m, type: m.uid === '-1' ? 1 : 0 }));
