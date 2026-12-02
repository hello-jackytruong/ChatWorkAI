import Fastify from 'fastify';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const { assets, storage } = vi.hoisted(() => ({
  assets: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  storage: vi.fn(),
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: { mediaAsset: assets, mediaAlbum: { findFirst: vi.fn() } },
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: import('fastify').FastifyRequest) => {
    request.user = { id: 'member', orgId: 'org', role: 'member' } as typeof request.user;
    request.mcpPatNickScope = ['allowed-nick'];
  },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({
  userHasGrant: async (_user: string, _resource: string, action: string) => action === 'access',
}));
vi.mock('../src/shared/storage/minio-client.js', () => ({ getObjectBuffer: storage }));
vi.mock('../src/modules/privacy/redact.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/privacy/redact.js')>(),
  buildPrivacyContext: async () => ({ privacyUnlocked: true }),
}));

const { mediaRoutes } = await import('../src/modules/media/media-routes.js');
const app = Fastify();
await app.register(mediaRoutes);
afterAll(() => app.close());
beforeEach(() => vi.resetAllMocks());

const source = {
  sourceIsPrivateNick: false,
  OR: [
    { source: { not: 'saved_from_chat' }, sourceZaloAccountId: null },
    { sourceZaloAccountId: { in: ['allowed-nick'] }, sourceZaloAccount: { orgId: 'org', archivedAt: null, privacyMode: 'sub' } },
  ],
};

it('applies PAT source permissions to list totals and omits direct storage links', async () => {
  assets.count.mockResolvedValue(1);
  assets.findMany.mockResolvedValue([{
    id: 'asset', name: 'Attachment', kind: 'image', visibility: 'public', thumbnailUrl: 'https://storage.example/thumb',
    blobs: [{ variantType: 'original', publicUrl: 'https://storage.example/blob' }],
  }]);
  const res = await app.inject('/api/v1/media?limit=1');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ total: 1, items: [{ id: 'asset', url: null, thumbnailUrl: null }] });
  expect(assets.count.mock.lastCall?.[0].where.AND).toContainEqual(source);
  expect(assets.findMany.mock.lastCall?.[0].where).toEqual(assets.count.mock.lastCall?.[0].where);
});

it('rejects an out-of-scope trash cursor and checks the download source before resolving storage', async () => {
  assets.findFirst.mockResolvedValue(null);
  const trash = await app.inject('/api/v1/media/trash?cursor=outside');
  expect(trash.statusCode).toBe(404);
  expect(assets.findMany).not.toHaveBeenCalled();
  expect(assets.findFirst.mock.lastCall?.[0].where).toMatchObject({ id: 'outside', AND: [source] });
  const download = await app.inject('/api/v1/media/asset/download?variant=watermarked');
  expect(download.statusCode).toBe(404);
  expect(assets.findFirst.mock.lastCall?.[0].where.AND).toContainEqual(source);
  expect(storage).not.toHaveBeenCalled();
});
