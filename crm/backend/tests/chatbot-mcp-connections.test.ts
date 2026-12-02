import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { validateConnectedEndpoint, publicConnectedAddress } from '../src/modules/chatbot/engine/connected-transport.js';

const protocol = '2025-03-26';
const token = 'synthetic-mcp-fixture-token';
const requests = vi.hoisted(() => [] as { body: any; authorization?: string }[]);
vi.mock('../src/modules/chatbot/engine/connected-transport.js', async importOriginal => ({
  ...await importOriginal<object>(),
  connectedRequest: async (url: string, options: { body: string; headers: Record<string, string>; signal: AbortSignal }) => {
    const body = JSON.parse(options.body);
    requests.push({ body, authorization: options.headers.Authorization });
    if (url.endsWith('/slow')) {
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new Error(token);
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 204 });
    const result = body.method === 'initialize' ? { protocolVersion: protocol } : body.method === 'tools/list'
      ? { tools: [{ name: 'lookup', description: token, annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }] }
      : { content: [{ type: 'text', text: token }] };
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  },
}));

it('accepts public HTTPS names and excludes local or special-purpose socket addresses', () => {
  expect(validateConnectedEndpoint('https://tools.example.test/mcp')).toBe('https://tools.example.test/mcp');
  for (const url of ['http://tools.example.test/mcp', 'https://localhost/mcp', 'https://127.0.0.1/mcp',
    'https://tools.internal/mcp', 'https://name:password@tools.example.test/mcp', 'https://tools.example.test/mcp?token=private'])
    expect(() => validateConnectedEndpoint(url)).toThrow();
  for (const [address, family] of [
    ['127.0.0.1', 4], ['100.64.0.1', 4], ['169.254.169.254', 4], ['192.168.1.1', 4], ['::ffff:127.0.0.1', 6], ['fd00::1', 6],
  ] as const) expect(publicConnectedAddress(address, family)).toBe(false);
  expect(publicConnectedAddress('8.8.8.8', 4)).toBe(true);
});

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('organization MCP connections', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let catalog: typeof import('../src/modules/chatbot/catalog/connections.js');
  let engine: typeof import('../src/modules/chatbot/engine/connected-tools.js');
  let withTenant: typeof import('../src/shared/tenant/tenant-context.js').withTenant;
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  const a = { orgId: 'org-a', userId: 'a', manager: false, canManageMcp: true, unlocked: false };
  const b = { ...a, orgId: 'org-b', userId: 'b' };
  const url = 'https://tools.example.test/mcp';

  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'f'.repeat(64));
    await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES('org-a','A',now()),('org-b','B',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,updated_at) VALUES('a','org-a','fixture','A','owner',now()),('b','org-b','fixture','B','owner',now());`);
    catalog = await import('../src/modules/chatbot/catalog/connections.js');
    engine = await import('../src/modules/chatbot/engine/connected-tools.js');
    ({ withTenant } = await import('../src/shared/tenant/tenant-context.js'));
    ({ prisma } = await import('../src/shared/database/prisma-client.js'));
  }, 180000);
  afterAll(async () => { await prisma?.$disconnect(); await db?.close(); vi.unstubAllEnvs(); });

  it('limits secret references to their tenant and endpoint, and blocks already-open tools after revocation', async () => {
    const secret = await withTenant(a.orgId, () => catalog.createConnectionSecret(a, { url, token }));
    expect(JSON.stringify(secret)).not.toContain(token);
    const config = { name: 'Fixture MCP', url, secretRef: secret.id, readOnlyTools: ['lookup'] };
    await expect(withTenant(b.orgId, () => catalog.saveOrganizationConnection(b, config))).rejects.toThrow();
    await expect(withTenant(a.orgId, () => catalog.saveOrganizationConnection(a, { ...config, url: 'https://other.example.test' }))).rejects.toThrow();
    const connection = await withTenant(a.orgId, () => catalog.saveOrganizationConnection(a, config));
    const toolId = 'mcp:' + connection.id + '/lookup';
    const available = await withTenant(a.orgId, () => engine.openConnectedTools(a.orgId, [toolId]));
    expect(available).toHaveLength(1);
    expect(JSON.stringify(available[0].schema)).not.toContain(token);
    expect(requests.every(entry => entry.authorization === 'Bearer ' + token)).toBe(true);
    const result = await withTenant(a.orgId, () => available[0].call({}));
    expect(JSON.stringify(result)).not.toContain(token);
    await withTenant(a.orgId, () => catalog.revokeConnectionSecret(a, secret.id));
    const count = requests.length;
    await expect(withTenant(a.orgId, () => available[0].call({}))).rejects.toThrow();
    expect(await withTenant(a.orgId, () => engine.openConnectedTools(a.orgId, [toolId]))).toEqual([]);
    expect(await withTenant(b.orgId, () => engine.openConnectedTools(b.orgId, [toolId]))).toEqual([]);
    expect(requests).toHaveLength(count);
  });

  it('blocks a previously selected ID when disabled or edited, and limits discovery tests per organization', async () => {
    const connection = await withTenant(a.orgId, () => catalog.saveOrganizationConnection(a, { name: 'Open fixture', url, readOnlyTools: ['lookup'] }));
    const toolId = 'mcp:' + connection.id + '/lookup';
    const available = await withTenant(a.orgId, () => engine.openConnectedTools(a.orgId, [toolId]));
    await withTenant(a.orgId, () => catalog.saveOrganizationConnection(a, { expectedRevision: connection.revision, enabled: false }, connection.id));
    await expect(withTenant(a.orgId, () => available[0].call({}))).rejects.toThrow();
    expect(await withTenant(a.orgId, () => engine.openConnectedTools(a.orgId, [toolId]))).toEqual([]);
    for (let count = 0; count < 10; count++) await withTenant(a.orgId, () => catalog.consumeConnectionCheck(a.orgId));
    await expect(withTenant(a.orgId, () => catalog.consumeConnectionCheck(a.orgId))).rejects.toMatchObject({ statusCode: 429 });
    await expect(withTenant(b.orgId, () => catalog.consumeConnectionCheck(b.orgId))).resolves.toBeUndefined();
  });

  it('returns sanitized diagnostics after an unresponsive discovery exceeds its timeout', async () => {
    const slow = url + '/slow';
    const secret = await withTenant(a.orgId, () => catalog.createConnectionSecret(a, { url: slow, token }));
    const connection = await withTenant(a.orgId, () =>
      catalog.saveOrganizationConnection(a, { name: 'Slow fixture', url: slow, secretRef: secret.id, readOnlyTools: ['lookup'] }));
    const result = await withTenant(a.orgId, () => engine.checkConnectedTools(a.orgId, connection.id));
    expect(result).toEqual({ ready: false, tools: [] });
    expect(JSON.stringify(result)).not.toContain(token);
  }, 10_000);
});
