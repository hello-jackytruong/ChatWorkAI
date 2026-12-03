import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpHttpServer } from '../src/http.ts';

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

async function connect(base, t) {
  const client = new Client({ name: 'fixture', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer zcrm_mcp_transport_fixture' } },
  }));
  t.after(() => client.close());
  return client;
}

test('advertises PAT-only transport without OAuth and exposes only token-selected reports', async t => {
  const rest = [];
  const audit = [];
  const crm = await listen(createServer((req, res) => {
    rest.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  }), t);
  const gateway = await listen(createMcpHttpServer({
    resource: 'https://fixture.example.test/mcp', crmUrl: crm, bridgeSecret: 'fixture',
    async exchange(_, operation) {
      return { scopes: ['crm:read'], actor: 'pat', orgId: 'fixture', userId: 'member', clientId: 'pat',
        connectionId: 'token-id', allowedTools: ['get_crm_report'], ...(operation && { crmToken: 'fixture' }) };
    },
    async workspaceAudit(event) { audit.push(event); },
  }), t);
  const metadata = await fetch(gateway + '/.well-known/oauth-protected-resource/mcp').then(res => res.json());
  assert.equal(Object.hasOwn(metadata, 'authorization_servers'), false);
  const client = await connect(gateway, t);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['get_crm_report']);
  const report = await client.callTool({ name: 'get_crm_report', arguments: { report: 'messages' } });
  assert.equal(report.isError, undefined);
  const denied = await fetch(gateway + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer zcrm_mcp_transport_fixture', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_contacts', arguments: {} } }),
  });
  assert.equal(denied.status, 403);
  await denied.text();
  assert.deepEqual(rest, ['/api/v1/reports/messages']);
  assert.equal(audit.find(event => event.reason === 'tool_not_allowed')?.source, 'pat');
});

test('lists upload tools only when a private directory exists for the PAT subject', async t => {
  const userId = randomUUID();
  const uploadRoot = await mkdtemp(join(tmpdir(), 'mcp-pat-uploads-'));
  t.after(() => rm(uploadRoot, { force: true, recursive: true }));
  const gateway = await listen(createMcpHttpServer({
    resource: 'https://fixture.example.test/mcp', crmUrl: 'http://127.0.0.1', bridgeSecret: 'fixture', uploadRoot,
    async exchange() {
      return { userId, scopes: ['crm:write'], actor: 'pat', allowedTools: ['send_message', 'send_attachments'] };
    },
  }), t);
  const client = await connect(gateway, t);
  const names = async () => (await client.listTools()).tools.map(tool => tool.name).sort();
  const userPath = join(uploadRoot, userId);
  assert.deepEqual(await names(), ['send_message']);
  await writeFile(userPath, '');
  assert.deepEqual(await names(), ['send_message']);
  await rm(userPath);
  await mkdir(userPath);
  assert.deepEqual(await names(), ['send_attachments', 'send_message']);
});

test('returns CRM send results and duplicate receipts, and surfaces uncertain or rejected sends as errors', async t => {
  const operationId = randomUUID();
  const message = { id: 'message', content: 'Fixture', echoId: 'fixture-echo', metadata: { mcpOperationId: operationId } };
  const duplicate = { success: true, status: 'success', duplicate: true, operationId };
  const requests = [];
  let status = 200;
  let payload = message;
  const crm = await listen(createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }), t);
  const audit = [];
  const gateway = await listen(createMcpHttpServer({
    resource: 'https://fixture.example.test/mcp', crmUrl: crm, bridgeSecret: 'fixture',
    async exchange(_, operation) {
      return { scopes: ['crm:write'], actor: 'pat', orgId: 'fixture', userId: 'member', clientId: 'pat',
        connectionId: 'token-id', allowedTools: ['send_message', 'get_mcp_approval_status'],
        ...(operation && { crmToken: 'fixture' }) };
    },
    async workspaceAudit(event) { audit.push(event); },
  }), t);
  const client = await connect(gateway, t);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['send_message']);

  const send = () => client.callTool({ name: 'send_message', arguments: { conversationId: 'fixture', content: 'Fixture', echoId: 'fixture-echo' } });
  const first = await send();
  assert.equal(first.isError, undefined);
  assert.deepEqual(first.structuredContent, message);
  payload = duplicate;
  const replay = await send();
  assert.equal(replay.isError, undefined);
  assert.deepEqual(replay.structuredContent, duplicate);
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ({
    method: 'POST', url: '/api/v1/conversations/fixture/messages', body: { content: 'Fixture', echoId: 'fixture-echo' },
  })));

  status = 409;
  for (const code of ['MCP_WRITE_IN_PROGRESS', 'MCP_WRITE_OUTCOME_UNKNOWN']) {
    payload = { code, operationId };
    const failed = await send();
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent, undefined);
    assert.ok(failed.content[0].text.includes(code));
    assert.ok(failed.content[0].text.includes(operationId));
  }
  assert.equal(audit.at(-1).outcome, 'unknown');
  assert.equal(audit.at(-1).details.operationId, operationId);

  status = 403;
  payload = { code: 'MCP_WRITE_OPERATION_BLOCKED' };
  const denied = await send();
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /403.*MCP_WRITE_OPERATION_BLOCKED/);
  assert.equal(audit.at(-1).outcome, 'denied');

  status = 200;
  payload = { ...message, metadata: { sendStatus: 'failed' } };
  const rejected = await send();
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /Zalo rejected the message/);
  assert.equal(audit.at(-1).outcome, 'failed');
});
