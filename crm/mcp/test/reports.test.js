import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClient, setToolAuthorization } from '../src/client.ts';
import { registerReportTools } from '../src/reports.ts';
import { createMcpHttpServer } from '../src/http.ts';

async function connect(t, crm, scopes = ['crm:read']) {
  const server = new McpServer({ name: 'reports-test', version: '1' });
  setToolAuthorization(server, { scopes: new Set(scopes), toolScopes: new Map(), resourceMetadata: 'https://crm.test/meta' });
  registerReportTools(server, crm);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'reports-test', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(() => client.close());
  return client;
}

test('reads custom and saved reports by POST while both tools require read scope', async t => {
  const calls = [];
  const client = await connect(t, async (path, request) => {
    calls.push([path, request]);
    return { labels: [], datasets: [] };
  });
  const tools = (await client.listTools()).tools;
  const schema = name => tools.find(tool => tool.name === name);
  assert.deepEqual(schema('run_custom_report')._meta.securitySchemes[0].scopes, ['crm:read']);
  assert.equal(schema('run_custom_report').annotations.readOnlyHint, true);
  assert.deepEqual(schema('create_saved_report')._meta.securitySchemes[0].scopes, ['crm:write']);
  assert.deepEqual(schema('get_audit_report')._meta.securitySchemes[0].scopes, ['crm:admin']);
  const config = { metrics: ['contacts_new'], groupBy: 'day', dateRange: { from: '2026-03-01', to: '2026-03-02' } };
  const custom = await client.callTool({ name: 'run_custom_report', arguments: config });
  assert.equal(custom.isError, undefined);
  const saved = await client.callTool({ name: 'run_saved_report', arguments: { reportId: 'saved-1' } });
  assert.equal(saved.isError, undefined);
  const denied = await client.callTool({ name: 'delete_saved_report', arguments: { reportId: 'saved-1' } });
  assert.equal(denied.isError, true);
  assert.deepEqual(calls, [
    ['/analytics/custom', { method: 'POST', body: config }],
    ['/saved-reports/saved-1/run', { method: 'POST' }],
  ]);
});

test('pages report tables with stable totals and rejects an overlong range before REST', async t => {
  let called = 0;
  const client = await connect(t, async () => {
    called++;
    return { from: '2026-01-01', to: '2026-01-03', timezone: 'UTC', data: [{ date: '2026-01-01' }, { date: '2026-01-02' }, { date: '2026-01-03' }] };
  });
  const args = { report: 'messages', from: '2026-01-01', to: '2026-01-03', page: 2, limit: 2 };
  const report = await client.callTool({ name: 'get_crm_report', arguments: args });
  assert.equal(report.isError, undefined);
  assert.deepEqual(report.structuredContent.data, [{ date: '2026-01-03' }]);
  assert.deepEqual(report.structuredContent.pagination.data, { page: 2, limit: 2, total: 3, hasMore: false });
  assert.equal((await client.callTool({ name: 'get_crm_report', arguments: { ...args, to: '2028-01-01' } })).isError, true);
  assert.equal(called, 1);
});

test('XLSX uses the fixed authenticated report path and rejects unexpected MIME and size', async t => {
  const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const bytes = Buffer.from('504b0304', 'hex');
  let response = { mimeType, filename: 'messages-report.xlsx', data: bytes.toString('base64'), size: bytes.length };
  const client = await connect(t, async (path, request) => {
    assert.equal(path, '/reports/export');
    assert.deepEqual(request.query, { type: 'messages', format: 'base64' });
    return response;
  });
  const exportFile = () => client.callTool({ name: 'export_crm_report', arguments: { type: 'messages' } });
  assert.equal((await exportFile()).structuredContent.data, response.data);
  response = { ...response, mimeType: 'text/html' };
  assert.equal((await exportFile()).isError, true);
  response = { ...response, mimeType, size: 512 * 1024 + 1 };
  assert.equal((await exportFile()).isError, true);
});

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('HTTP and stdio expose the same scoped report groups and forward export authorization', async t => {
  const calls = [];
  const row = { date: '2026-01-02', sent: 4, received: 3, total: 7 };
  const fixture = { from: '2026-01-01', to: '2026-01-02', timezone: 'UTC', data: [row] };
  const crmUrl = await listen(createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/mcp/stdio/authorize') {
      assert.equal(req.headers.authorization, 'Bearer fixture-stdio');
      res.end(JSON.stringify({ credential: 'fixture-report-credential' }));
      return;
    }
    calls.push([req.url, req.headers.authorization, req.headers['x-zalocrm-mcp-credential']]);
    if (req.url.startsWith('/api/v1/reports/export')) {
      res.statusCode = 403;
      res.end(JSON.stringify({ code: 'reports_member_forbidden' }));
      return;
    }
    res.end(JSON.stringify(fixture));
  }), t);

  const http = createMcpHttpServer({
    resource: 'https://reports.example.test/mcp', issuer: 'https://login.example.test', crmUrl, bridgeSecret: 'fixture',
    async exchange(token, operation) {
      if (token !== 'fixture-http') return null;
      return { userId: 'fixture', scopes: ['crm:read'], ...(operation && { crmToken: 'delegated' }) };
    },
  });
  const serverUrl = await listen(http, t);
  const stdio = new Client({ name: 'report-stdio', version: '1' });
  const httpClient = new Client({ name: 'report-http', version: '1' });
  await stdio.connect(new StdioClientTransport({
    command: process.execPath,
    args: [new URL('../src/index.ts', import.meta.url).pathname],
    env: { ZALOCRM_URL: crmUrl, ZALOCRM_TOKEN: 'fixture-stdio', MCP_REPORTS_ENABLED: 'true' },
  }));
  t.after(() => stdio.close());
  await httpClient.connect(new StreamableHTTPClientTransport(new URL(serverUrl + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer fixture-http' } },
  }));
  t.after(() => httpClient.close());

  const args = { report: 'messages', from: fixture.from, to: fixture.to };
  const result = await stdio.callTool({ name: 'get_crm_report', arguments: args });
  assert.deepEqual(result.structuredContent.data, [row]);
  assert.deepEqual((await httpClient.callTool({ name: 'get_crm_report', arguments: args })).structuredContent, result.structuredContent);
  const denied = await httpClient.callTool({ name: 'export_crm_report', arguments: { type: 'messages' } });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /403.*reports_member_forbidden/);
  assert.deepEqual(calls, [
    ['/api/v1/reports/messages?from=2026-01-01&to=2026-01-02', 'McpStdio fixture-report-credential', undefined],
    ['/api/v1/reports/messages?from=2026-01-01&to=2026-01-02', undefined, 'delegated'],
    ['/api/v1/reports/export?type=messages&format=base64', undefined, 'delegated'],
  ]);
});

test('report export uses the fixed CRM client request deadline', async t => {
  const deadlines = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    return timeout(20);
  });
  const url = await listen(createServer(() => {}), t);
  const crm = createClient(url, 'fixture-token');
  const client = await connect(t, crm);
  const result = await client.callTool({ name: 'export_crm_report', arguments: { type: 'messages' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /request timed out/);
  assert.ok(deadlines.includes(30_000));
});
