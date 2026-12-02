import { beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  readScan: vi.fn(), updateScan: vi.fn(), scanRoster: vi.fn(), groups: vi.fn(),
  authorize: vi.fn(), audit: vi.fn(), access: vi.fn(),
}));

vi.mock('../src/shared/database/prisma-client.js', () => {
  const prisma = {
    groupScan: { findUnique: fixture.readScan, update: fixture.updateScan },
    user: { findFirst: vi.fn().mockResolvedValue({ role: 'member' }) },
    zaloAccount: { findFirst: vi.fn().mockResolvedValue({ id: 'nick-a' }) },
  };
  return { prisma, tenantTransaction: async (fn: (tx: typeof prisma) => unknown) => fn(prisma) };
});
vi.mock('../src/modules/zalo/zalo-access-middleware.js', () => ({ checkZaloAccess: fixture.access }));
vi.mock('../src/modules/mcp-auth/workspace-policy.js', () => ({ authorizeMcpDispatch: fixture.authorize }));
vi.mock('../src/modules/mcp-auth/workspace-job-audit.js', () => ({ recordMcpJobOutcome: fixture.audit }));
vi.mock('../src/modules/zalo/group-roster.js', () => ({ scanGroupRoster: fixture.scanRoster }));
vi.mock('../src/modules/zalo/zalo-route-helpers.js', () => ({ currentZaloGroupIds: fixture.groups }));

const { processGroupScan } = await import('../src/modules/zalo/group-scan-worker.js');
const provenance = { orgId: 'org-a', actorId: 'requester', source: 'pat', connectionId: 'token', generation: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  fixture.readScan.mockResolvedValue({
    orgId: 'org-a', id: 'scan-job', zaloAccountId: 'nick-a', state: 'queued',
    groupIds: ['group-a', 'group-revoked', 'group-b'], requestedById: 'requester', mcpProvenance: provenance,
  });
  fixture.authorize.mockImplementation(async (_provenance, _serialize, onScope) => { onScope?.(['nick-a']); return null; });
  fixture.access.mockResolvedValue('ok');
  fixture.groups.mockResolvedValue(new Set(['group-a', 'group-b']));
  fixture.scanRoster.mockResolvedValue({ members: 2, friends: 1, truncated: false });
});

it('checks the token on dequeue before reading any Zalo group', async () => {
  fixture.authorize.mockResolvedValueOnce('MCP_CONNECTION_REVOKED');
  await processGroupScan('scan-job');
  expect(fixture.groups).not.toHaveBeenCalled();
  expect(fixture.scanRoster).not.toHaveBeenCalled();
  expect(fixture.updateScan).toHaveBeenCalledExactlyOnceWith({
    where: { id: 'scan-job' }, data: { state: 'failed', error: 'MCP_CONNECTION_REVOKED', completedAt: expect.any(Date) },
  });
});

it('skips a group whose membership disappeared and records a partial scan', async () => {
  await processGroupScan('scan-job');
  expect(fixture.groups).toHaveBeenCalledWith('nick-a');
  expect(fixture.scanRoster.mock.calls.map(([, , groupId]) => groupId)).toEqual(['group-a', 'group-b']);
  expect(fixture.updateScan.mock.calls.at(-1)?.[0]).toMatchObject({ where: { id: 'scan-job' }, data: { state: 'partial' } });
});

it('passes a current authorization checkpoint to the roster before persistence', async () => {
  fixture.scanRoster.mockImplementationOnce(async (_orgId, _nick, _group, checkpoint) => {
    fixture.authorize.mockResolvedValue('MCP_WORKSPACE_PAUSED');
    await checkpoint();
    throw new Error('revoked worker passed the checkpoint');
  });
  await processGroupScan('scan-job');
  expect(fixture.scanRoster).toHaveBeenCalledTimes(1);
  expect(fixture.updateScan.mock.calls.at(-1)?.[0]).toMatchObject({
    where: { id: 'scan-job' }, data: { state: 'failed', error: 'MCP_WORKSPACE_PAUSED' },
  });
  expect(fixture.updateScan.mock.calls.some(([call]) => call.data.scannedGroups)).toBe(false);
  expect(fixture.audit).toHaveBeenCalledWith(provenance, 'scan-job', 'group_scan_job', 'denied', 'MCP_WORKSPACE_PAUSED');
});
