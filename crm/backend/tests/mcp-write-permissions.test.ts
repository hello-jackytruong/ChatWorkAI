import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  contact: { findFirst: vi.fn().mockResolvedValue(null) },
  friend: { findFirst: vi.fn().mockResolvedValue(null) },
}));
const readTags = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: db, tenantTransaction: vi.fn() }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => { req.user = { id: 'u', orgId: 'org', role: 'member' }; },
}));
vi.mock('../src/modules/tags/tag-service.js', () => ({
  getCrmTags: readTags, getFriendTags: readTags, addCrmTag: vi.fn(), addFriendTag: vi.fn(),
}));

import { registerContactCrmTagRoutes, registerFriendTagRoutes } from '../src/modules/tags/tag-routes.js';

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
