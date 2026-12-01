// isSelf may refer to the actor (for example an admin removing somebody else).
// Only the affected member IDs establish that the connected nick left.
type Member = { id: string; dName?: string; avatar?: string };
type Event = { type: string; threadId?: string; isSelf?: boolean; data?: { groupId?: string; updateMembers?: Member[]; time?: string } };
type Action = 'join' | 'leave' | 'invalidate' | 'rejoin' | 'revoke' | 'checkAccess';

export function memberChange(event: Event, ownUid: string) {
  const groupId = event.threadId || event.data?.groupId;
  if (!groupId || !['join', 'leave', 'remove_member', 'block_member', 'add_admin', 'remove_admin', 'update_setting'].includes(event.type)) return null;
  const members = (event.data?.updateMembers ?? []).filter(m => typeof m?.id === 'string' && m.id);
  const self = members.some(m => m.id === ownUid);
  let action: Action = ['update_setting', 'remove_admin', 'add_admin'].includes(event.type) ? 'checkAccess' : 'invalidate';
  if (members.length && event.type === 'join') action = self ? 'rejoin' : 'join';
  if (members.length && ['leave', 'remove_member', 'block_member'].includes(event.type)) action = self ? 'revoke' : 'leave';
  const timestamp = Number(event.data?.time);
  const ms = timestamp < 1e12 ? timestamp * 1000 : timestamp;
  const eventAt = ms > 0 && Number.isFinite(new Date(ms).getTime()) ? new Date(ms) : undefined;
  return { groupId, members, action, eventAt };
}
