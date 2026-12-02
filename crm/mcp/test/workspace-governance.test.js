import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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

test('preserves a CRM approval result through a tool that normally projects its REST response', async t => {
  const id = 'ef46da9f-af2c-4949-b24c-a3875a619606';
  const result = { status: 'approval_required', approvalId: id, operationId: id,
    approvalUrl: 'https://fixture.example.test/settings/dev/mcp?tab=approvals&approvalId=' + id };
  const crm = await listen(createServer((req, res) => {
    req.resume();
    res.writeHead(req.method === 'GET' ? 200 : 202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  }), t);
  const gateway = await listen(createMcpHttpServer({
    resource: 'https://fixture.example.test/mcp', crmUrl: crm, bridgeSecret: 'fixture', approvalStatus: true,
    async exchange(_, operation) {
      return { scopes: ['crm:write'], actor: 'human', allowedTools: ['send_message', 'get_mcp_approval_status'],
        ...(operation && { crmToken: 'fixture' }) };
    },
  }), t);
  const client = await connect(gateway, t);
  const proposed = await client.callTool({ name: 'send_message', arguments: { conversationId: 'fixture', content: 'test preview', echoId: 'fixture-echo' } });
  assert.equal(proposed.isError, undefined);
  assert.deepEqual(proposed.structuredContent, result);
  const status = await client.callTool({ name: 'get_mcp_approval_status', arguments: { operationId: id } });
  assert.equal(status.isError, undefined);
  assert.equal(status.structuredContent.status, 'approval_required');
});
