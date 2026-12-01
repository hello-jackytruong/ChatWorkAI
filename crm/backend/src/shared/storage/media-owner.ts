import { extname } from 'node:path';
import { mimeToExt } from './types.js';

export type MediaOwner = { orgId: string } & (
  | { kind: 'shared' }
  | { kind: 'contacts' | 'groups' | 'users' | 'conversations'; id: string }
);

export function libraryOwner(orgId: string, userId: string | null): MediaOwner {
  return userId ? { orgId, kind: 'users', id: userId } : { orgId, kind: 'shared' };
}

export function conversationOwner(conversation: {
  id: string; orgId: string; threadType: string; externalThreadId: string | null; contactId: string | null;
}): MediaOwner {
  const { orgId, contactId, externalThreadId } = conversation;
  if (conversation.threadType === 'group' && externalThreadId) {
    return { orgId, kind: 'groups', id: externalThreadId };
  }
  if (conversation.threadType === 'user' && contactId) {
    return { orgId, kind: 'contacts', id: contactId };
  }
  // Older conversations may have no contact or group mapping.
  return { orgId, kind: 'conversations', id: conversation.id };
}

function segment(id: string): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid media owner ID');
  return id;
}

export function ownerFolder(owner: MediaOwner): string {
  return owner.kind === 'shared' ? 'shared' : `${owner.kind}/${segment(owner.id)}`;
}

export function newMediaKey(owner: MediaOwner, hash: string, mime: string, name?: string, now = new Date()): string {
  const month = now.toISOString().slice(0, 7).replace('-', '/');
  const extension = mimeToExt(mime) || extname(name ?? '').toLowerCase();
  const suffix = /^\.[a-z0-9]{1,12}$/.test(extension) ? extension : '';
  return `media/${segment(owner.orgId)}/${ownerFolder(owner)}/${month}/${hash}${suffix}`;
}
