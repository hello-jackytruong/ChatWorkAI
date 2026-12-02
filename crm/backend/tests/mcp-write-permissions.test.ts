import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  contact: { findFirst: vi.fn().mockResolvedValue(null) },
  friend: { findFirst: vi.fn().mockResolvedValue(null) },
  tag: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
  zaloAccount: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn() },
}));
const auth = vi.hoisted(() => ({ pat: false, scope: undefined as string[] | undefined }));
const readTags = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const recount = vi.hoisted(() => vi.fn().mockResolvedValue({ updated: 1 }));
const addFriendTag = vi.hoisted(() => vi.fn());
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: db, tenantTransaction: vi.fn() }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => {
    req.user = { id: 'u', orgId: 'org', role: 'member' };
    req.mcpPatNickScope = auth.scope;
    if (auth.pat) req.mcpProvenance = { source: 'pat' };
  },
}));
vi.mock('../src/modules/tags/tag-service.js', () => ({
  getCrmTags: readTags, getFriendTags: readTags, addCrmTag: vi.fn(), addFriendTag,
  recountUsage: recount,
}));

import { registerContactCrmTagRoutes, registerFriendTagRoutes, registerTagRoutes } from '../src/modules/tags/tag-routes.js';

it('rejects tags for missing or other-organization targets before invoking tag services', async () => {
  const app = Fastify();
  await app.register(registerContactCrmTagRoutes, { prefix: '/contacts' });
  await app.register(registerFriendTagRoutes, { prefix: '/friends' });
  try {
    for (const url of ['/contacts/k/crm-tags', '/friends/f/tags']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url, payload: { tagId: 't' } })).statusCode).toBe(404);
    }
    expect(db.contact.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'k', orgId: 'org' } }));
    expect(db.friend.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'f', orgId: 'org' } }));
    expect(readTags).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('keeps PAT tag definition reads inside scope and never runs recount', async () => {
  auth.pat = true;
  auth.scope = ['allowed'];
  db.zaloAccount.findMany.mockResolvedValueOnce([{ id: 'allowed', archivedAt: null }, { id: 'other', archivedAt: null }]);
  const app = Fastify();
  await app.register(registerTagRoutes, { prefix: '/tags' });
  try {
    expect((await app.inject('/tags?scope=friend&recount=1')).statusCode).toBe(403);
    expect(recount).not.toHaveBeenCalled();
    expect((await app.inject('/tags?scope=friend&cursor=hidden')).statusCode).toBe(404);
    expect(db.tag.findMany).not.toHaveBeenCalled();
    expect(db.tag.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      id: 'hidden', orgId: 'org', scope: 'friend',
      AND: [{ OR: [{ zaloAccountId: null }, { zaloAccountId: { in: ['allowed'] } }] }],
    }) }));
  } finally {
    auth.pat = false;
    auth.scope = undefined;
    await app.close();
  }
});

it('requires a concrete existing manual tag ID for a permitted PAT friend assignment', async () => {
  auth.pat = true;
  auth.scope = ['allowed'];
  db.friend.findFirst.mockResolvedValueOnce({ zaloAccountId: 'allowed', zaloAccount: { ownerUserId: 'u', privacyMode: 'sub' } });
  db.zaloAccount.findFirst.mockResolvedValueOnce({ ownerUserId: 'u' });
  const app = Fastify();
  await app.register(registerFriendTagRoutes, { prefix: '/friends' });
  try {
    const response = await app.inject({ method: 'POST', url: '/friends/f/tags', payload: {
      tagName: 'Auto-created tag', autoCreate: true, source: 'zalo_real',
    } });
    expect(response.statusCode).toBe(403);
    expect(addFriendTag).not.toHaveBeenCalled();
  } finally {
    auth.pat = false;
    auth.scope = undefined;
    await app.close();
  }
});
