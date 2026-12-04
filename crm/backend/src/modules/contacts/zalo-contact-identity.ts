import { prisma } from '../../shared/database/prisma-client.js';
import { validatePublicHttpsUrl } from '../../shared/utils/public-https-post.js';

const phoneLookups = new Map<string, { zaloName?: string; avatar?: string; expires: number }>();
const phoneLookupKey = (orgId: string, accountId: string, uid: string) => JSON.stringify([orgId, accountId, uid]);

// Opening chat from a lookup is allowed without creating a Contact or Friend.
// Retain the verified snapshot briefly so the first message can create it with a name.
export function rememberZaloPhoneIdentity(orgId: string, accountId: string, uid: string,
  profile: { zaloName?: unknown; avatar?: unknown }) {
  const zaloName = zaloContactName(profile.zaloName);
  const avatar = zaloContactAvatar(profile.avatar);
  if (!zaloName && !avatar) return;
  if (phoneLookups.size >= 1000) {
    const [oldest] = phoneLookups.keys();
    if (oldest) phoneLookups.delete(oldest);
  }
  phoneLookups.set(phoneLookupKey(orgId, accountId, uid), { zaloName, avatar, expires: Date.now() + 5 * 60_000 });
}

export function recentZaloPhoneIdentity(orgId: string, accountId: string, uid: string) {
  const key = phoneLookupKey(orgId, accountId, uid);
  const profile = phoneLookups.get(key);
  if (profile && profile.expires > Date.now()) return profile;
  phoneLookups.delete(key);
  return undefined;
}

export function zaloContactName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && !/^(?:unknown|kh chưa rõ|khách hàng zalo)$/i.test(name) ? name : undefined;
}

export function zaloContactAvatar(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096) return undefined;
  try { return validatePublicHttpsUrl(value.trim()).href; }
  catch { return undefined; }
}

/** Fill provider identity without replacing an existing CRM name or image. */
export async function fillZaloContactIdentity(orgId: string, contactId: string, profile: { zaloName?: unknown; avatar?: unknown }) {
  const name = zaloContactName(profile.zaloName);
  const avatar = zaloContactAvatar(profile.avatar);
  const scope = { id: contactId, orgId, mergedInto: null };
  if (name) await prisma.contact.updateMany({
    where: { ...scope, OR: [{ fullName: null }, { fullName: '' },
      { fullName: { in: ['Unknown', 'KH chưa rõ', 'Khách hàng Zalo'], mode: 'insensitive' } }] },
    data: { fullName: name },
  });
  if (avatar) await prisma.contact.updateMany({
    where: { ...scope, OR: [{ avatarUrl: null }, { avatarUrl: '' }] },
    data: { avatarUrl: avatar },
  });
}
