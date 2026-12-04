import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { findFirst, getObject, getBytes } = vi.hoisted(() => ({
  findFirst: vi.fn(), getObject: vi.fn(), getBytes: vi.fn(),
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: any) => {
    request.user = { orgId: 'org-a', id: 'viewer', role: 'owner' };
    if (request.headers['x-mcp']) request.mcpProvenance = { source: 'pat' };
  },
}));
vi.mock('../src/modules/privacy/redact.js', () => ({
  buildPrivacyContext: async () => ({ privacyUnlocked: false }),
}));
vi.mock('../src/modules/rbac/rbac-middleware.js', () => ({ requireGrant: () => async () => {} }));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: { message: { findFirst } } }));
vi.mock('../src/modules/zalo/zalo-history-media.js', () => ({ historyMediaObject: getObject, readHistoryMediaBytes: getBytes }));

describe('private historical media API', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    vi.resetAllMocks();
    app = Fastify();
    await app.register((await import('../src/modules/chat/history-media-routes.js')).historyMediaRoutes);
  });
  afterEach(async () => { await app.close(); });

  it('checks conversation scope and supports authenticated byte ranges without caching', async () => {
    findFirst.mockResolvedValue({ conversation: { zaloAccountId: 'nick' } });
    getObject.mockResolvedValue({ key: 'private-object', mime: 'video/mp4', size: 6 });
    getBytes.mockResolvedValue(Buffer.from('cde'));
    const response = await app.inject({ url: '/api/v1/chat/history-media/abc/0', headers: { range: 'bytes=2-4' } });
    expect(response.statusCode).toBe(206);
    expect(response.body).toBe('cde');
    expect(getBytes).toHaveBeenCalledWith('private-object', 2, 4);
    expect(response.headers).toMatchObject({ 'cache-control': 'private, no-store', 'content-range': 'bytes 2-4/6' });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: 'abc', isDeleted: false, conversation: { orgId: 'org-a', deletedAt: null,
        zaloAccount: { AND: [expect.objectContaining({ OR: expect.any(Array) }), { OR: [{ privacyMode: 'sub' }] }] } },
    } }));
  });

  it('does not access storage when the caller loses rights or uses MCP', async () => {
    findFirst.mockResolvedValue(null);
    expect((await app.inject({ url: '/api/v1/chat/history-media/abc/0' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/v1/chat/history-media/abc/0', headers: { 'x-mcp': 'on' } })).statusCode).toBe(404);
    expect(getObject).not.toHaveBeenCalled();
    expect(getBytes).not.toHaveBeenCalled();
  });
});
