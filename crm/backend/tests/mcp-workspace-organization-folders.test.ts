import Fastify from 'fastify';
import { afterAll, expect, it, vi } from 'vitest';

const { folders, transactions } = vi.hoisted(() => ({
  folders: { findFirst: vi.fn(), create: vi.fn() }, transactions: vi.fn(),
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: { accountFolder: folders, zaloAccount: { count: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.length } },
  tenantTransaction: transactions,
}));
vi.mock('../src/modules/zalo/zalo-scope.js', () => ({ getZaloScope: async () => ({ isOrgAdmin: true }) }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: import('fastify').FastifyRequest) => {
    request.user = { id: 'member', orgId: 'org', role: 'admin' } as typeof request.user;
    request.mcpPatNickScope = ['allowed-nick'];
  },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: async () => true }));

const { folderRoutes } = await import('../src/modules/chat/folder-routes.js');
const app = Fastify();
await app.register(folderRoutes);
afterAll(() => app.close());

it('rejects the entire mixed-nick folder create before any database mutation', async () => {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/account-folders', payload: { name: 'Work', accountIds: ['allowed-nick', 'other-nick'] },
  });
  expect(response.statusCode).toBe(403);
  expect(folders.findFirst).not.toHaveBeenCalled();
  expect(folders.create).not.toHaveBeenCalled();
  expect(transactions).not.toHaveBeenCalled();
});
