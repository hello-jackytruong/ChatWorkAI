import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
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

test('HTTP negotiates MCP and checks the identity and scope on every request', async (t) => {
  const calls = [];
  const crmUrl = await listen(createServer((req, res) => {
    calls.push([req.url, req.headers['x-zalocrm-mcp-credential'], req.headers['content-type']]);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ contacts: [] }));
  }), t);
  const resource = 'https://mcp.example.test/mcp';
  const uploadRoot = await mkdtemp(join(tmpdir(), 'zalocrm-mcp-upload-'));
  t.after(() => rm(uploadRoot, { recursive: true, force: true }));
  const saleId = '00000000-0000-4000-8000-000000000001';
  const managerId = '00000000-0000-4000-8000-000000000002';
  await mkdir(join(uploadRoot, managerId));
  await symlink(join(uploadRoot, managerId), join(uploadRoot, saleId));
  const server = createMcpHttpServer({
    resource, issuer: 'https://auth.example.test', crmUrl, bridgeSecret: 'fixture',
    uploadRoot, allowedOrigins: ['https://app.example.test'],
    async exchange(token, operation) {
      if (token === 'administrator') {
        return { ...(operation && { crmToken: 'crm-' + token }), userId: managerId, scopes: ['crm:admin'] };
      }
      if (token === 'sale' || token === 'manager') {
        return {
          ...(operation && { crmToken: 'crm-' + token }),
          userId: token === 'sale' ? saleId : managerId,
          scopes: token === 'sale' ? ['crm:read'] : ['crm:read', 'crm:write'],
        };
      }
      return null;
    },
  });
  const url = await listen(server, t);
  const connect = async (token) => {
    const client = new Client({ name: token, version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    t.after(() => client.close());
    return client;
  };
  const metadata = await fetch(url + '/.well-known/oauth-protected-resource/mcp').then(res => res.json());
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, ['https://auth.example.test']);
  const unauthorized = await fetch(url + '/mcp', { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('www-authenticate'), /resource_metadata=.*scope="crm:read"/);
  const preflight = await fetch(url + '/mcp', {
    method: 'OPTIONS', headers: { Origin: 'https://app.example.test', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.example.test');
  const malformed = await fetch(url + '/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer sale', 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  const tooLarge = await fetch(url + '/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer sale', 'Content-Type': 'application/json' }, body: 'a'.repeat(1024 * 1024 + 1),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal((await fetch(url + '/mcp', {
    method: 'POST', headers: { Origin: 'https://foreign.example.test', Authorization: 'Bearer sale' },
  })).status, 403);
  const [sale, manager] = await Promise.all([connect('sale'), connect('manager')]);
  const { tools } = await sale.listTools();
  assert.ok(tools.find(tool => tool.name === 'search_contacts'));
  assert.equal(tools.some(tool => tool.name === 'send_attachments'), false);
  assert.equal((await manager.listTools()).tools.some(tool => tool.name === 'send_attachments'), true);
  assert.ok(tools.find(tool => tool.name === 'create_group')._meta.securitySchemes[0].scopes.includes('group:admin'));
  const [saleRead, managerRead] = await Promise.all([
    sale.callTool({ name: 'search_contacts', arguments: { search: 'sale' } }),
    manager.callTool({ name: 'search_contacts', arguments: { search: 'manager' } }),
  ]);
  assert.equal(saleRead.isError, undefined);
  assert.equal(managerRead.isError, undefined);
  assert.deepEqual(calls.map(([path, token]) => [new URL(path, crmUrl).searchParams.get('search'), token]).sort(), [
    ['manager', 'crm-manager'], ['sale', 'crm-sale'],
  ]);
  const call = (token, name, args) => fetch(url + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const denied = await call('sale', 'add_contact_note', { contactId: 'contact', body: 'valid' });
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get('www-authenticate'), /error="insufficient_scope", scope="crm:read crm:write"/);
  const groupDenied = await call('manager', 'create_group', { accountId: 'nick', name: 'Group', memberIds: ['123'] });
  assert.equal(groupDenied.status, 403);
  assert.match(groupDenied.headers.get('www-authenticate'), /scope="crm:read crm:write group:admin"/);
  assert.equal(calls.length, 2);

  const admin = await connect('administrator');
  const uploadFile = base64 => admin.callTool({ name: 'upload_chatbot_document', arguments: {
    title: 'Fixture upload', upload: { type: 'file', filename: 'fixture.pdf', base64 },
  } });
  const allowedUpload = await uploadFile(Buffer.alloc(512 * 1024, 1).toString('base64'));
  assert.equal(allowedUpload.isError, undefined);
  assert.equal(calls[2][0], '/api/v1/chatbot/documents');
  assert.match(calls[2][2], /^multipart\/form-data;/);
  const blockedUpload = await uploadFile(Buffer.alloc(512 * 1024 + 1, 1).toString('base64'));
  assert.equal(blockedUpload.isError, true);
  assert.equal(calls.length, 3);
});

test('HTTP audits authenticated tool attempts before work and keeps authoritative outcomes', async (t) => {
  const events = [];
  const rest = [];
  const startedBeforeRest = [];
  let failStart = false;
  let failFinish = false;
  const operationId = '391f7bb7-b610-497b-b222-ab836790fd6e';
  const privateInput = 'private-prompt-0901234567';
  const crmUrl = await listen(createServer((req, res) => {
    const trace = req.headers['x-zalocrm-mcp-credential'];
    rest.push(trace);
    startedBeforeRest.push(events.some(event => event.traceId === trace && event.outcome === 'running'));
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('/resource-denied/')) {
      res.writeHead(403);
      return res.end(JSON.stringify({ error: privateInput, code: privateInput }));
    }
    if (req.url.endsWith('/bulk-action')) {
      return res.end(JSON.stringify({ results: [{ status: 'in_progress' }, { status: 'denied', id: privateInput }] }));
    }
    res.writeHead(req.url.includes('sync-operations') ? 202 : 200);
    return res.end(JSON.stringify({ operation: { operationId, status: 'pending' }, contacts: [] }));
  }), t);
  const gateway = await listen(createMcpHttpServer({
    resource: 'https://mcp.example.test/mcp', issuer: 'https://mcp.example.test/', crmUrl, bridgeSecret: 'private-bridge',
    async exchange(token, operation) {
      if (token === 'invalid') return null;
      return { orgId: 'org', userId: 'actor', actor: token === 'worker' ? 'worker' : 'human',
        chatbot: token === 'worker', clientId: 'client', connectionId: 'connection',
        scopes: token === 'read' ? ['crm:read'] : ['crm:read', 'crm:write', 'crm:admin'],
        ...(token === 'paused' && { denied: 'workspace_paused' }),
        ...(operation && { crmToken: operation.traceId ?? 'missing-trace',
          operation: operation.url.includes('/sync-operations') ? 'POST /api/v1/zalo-accounts/:id/sync-operations' : undefined }) };
    },
    async chatbotGrant(secret) {
      if (secret !== 'valid') return null;
      return { assistantRunId: '8548a37e-675f-4a65-9078-cd14be5eac51', tools: ['add_contact_note'],
        async execute() { return { operationId, status: 'proposed' }; } };
    },
    async workspaceAudit(event) {
      await Promise.resolve();
      if (event.outcome === 'running' ? failStart : failFinish) throw new Error(privateInput);
      events.push(event);
    },
  }), t);
  const call = (token, name, args, grant) => fetch(gateway + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'X-ZaloCRM-MCP-Trace': 'client-supplied-trace', ...(grant && { 'X-ZaloCRM-Run-Grant': grant }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const search = await call('read', 'search_contacts', { search: privateInput }).then(res => res.json());
  assert.equal(search.result.isError, undefined);
  const traceId = search.result._meta['zalocrm/traceId'];
  assert.match(traceId, /^[\da-f-]{36}$/i);
  assert.deepEqual(rest, [traceId]);
  assert.deepEqual(startedBeforeRest, [true]);
  assert.deepEqual(events.slice(0, 2).map(e => [e.traceId, e.outcome, e.source, e.actorId, e.connectionId]),
    [[traceId, 'running', 'oauth', 'actor', 'connection'], [traceId, 'success', 'oauth', 'actor', 'connection']]);

  assert.equal((await call('read', 'add_contact_note', { contactId: 'contact', body: privateInput })).status, 403);
  assert.equal(events.at(-1).reason, 'insufficient_scope');
  assert.equal(events.at(-1).outcome, 'denied');
  const paused = await call('paused', 'search_contacts', {});
  assert.equal(paused.status, 403);
  assert.equal((await paused.json()).code, 'MCP_WORKSPACE_PAUSED');
  assert.equal(events.at(-1).reason, 'workspace_paused');
  assert.equal((await call('invalid', 'search_contacts', {})).status, 401);
  assert.equal(events.at(-1).reason, 'workspace_paused');
  const malformed = await call('read', 'search_contacts', { limit: privateInput }).then(res => res.json());
  assert.ok(malformed.error || malformed.result.isError);
  assert.equal(events.at(-1).outcome, 'failed');
  assert.equal(events.at(-1).reason, 'validation_failed');
  const denied = await call('write', 'add_contact_note', { contactId: 'resource-denied', body: privateInput }).then(res => res.json());
  assert.equal(denied.result.isError, true);
  assert.equal(events.at(-1).outcome, 'denied');
  assert.equal(events.at(-1).reason, 'resource_denied');
  await call('write', 'sync_zalo_nicks', { accountIds: ['a', 'b'], target: 'contacts', confirm: true, idempotencyKey: privateInput });
  assert.equal(rest.at(-1), rest.at(-2));
  assert.equal(events.at(-1).outcome, 'accepted');
  assert.equal(events.at(-1).details.items.length, 2);
  assert.deepEqual(events.at(-1).details.items.map(item => item.operationId), [operationId, operationId]);
  assert.deepEqual(events.at(-1).details.items.map(item => item.operation), Array(2).fill('POST /api/v1/zalo-accounts/:id/sync-operations'));
  await call('write', 'run_zalo_nick_bulk_action', { accountIds: ['a', 'b'], action: 'reconnect', confirm: true });
  assert.equal(events.at(-1).outcome, 'partial');
  assert.deepEqual(events.at(-1).details.items.map(item => item.outcome), ['accepted', 'denied']);

  assert.equal((await call('worker', 'add_contact_note', { body: privateInput }, 'wrong')).status, 403);
  assert.equal(events.at(-1).reason, 'run_grant_denied');
  await call('worker', 'add_contact_note', { body: privateInput }, 'valid');
  assert.equal(events.at(-1).source, 'worker');
  assert.equal(events.at(-1).outcome, 'accepted');
  assert.equal(events.at(-1).details.assistantRunId, '8548a37e-675f-4a65-9078-cd14be5eac51');
  assert.equal(events.at(-1).details.operationId, operationId);
  assert.doesNotMatch(JSON.stringify(events), /private-prompt|private-bridge|client-supplied-trace|resource-denied/);

  const before = rest.length;
  failStart = true;
  const unavailable = await call('read', 'search_contacts', {}).then(res => res.json());
  assert.ok(unavailable.result?.isError || unavailable.error);
  assert.equal(rest.length, before);
  failStart = false;
  failFinish = true;
  const finished = await call('write', 'add_contact_note', { contactId: 'contact', body: privateInput }).then(res => res.json());
  assert.equal(finished.result.isError, undefined);
  assert.equal(events.at(-1).outcome, 'running');
  assert.equal(rest.length, before + 1);
});

test('HTTP does not dispatch an audited write after the caller disconnects during its start write', { timeout: 5000 }, async (t) => {
  const start = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const completion = Promise.withResolvers();
  let delegated = 0;
  const server = createMcpHttpServer({
    resource: 'https://mcp.example.test/mcp', issuer: 'https://mcp.example.test/', crmUrl: 'http://127.0.0.1', bridgeSecret: 'fixture',
    async exchange(_token, operation) {
      if (operation) delegated++;
      return { scopes: ['crm:write'], userId: 'actor', orgId: 'org' };
    },
    async workspaceAudit(event) {
      if (event.outcome === 'running') {
        start.resolve();
        await release.promise;
      } else completion.resolve(event);
    },
  });
  server.on('request', (_request, response) => response.once('close', closed.resolve));
  const gateway = await listen(server, t);
  const controller = new AbortController();
  const request = fetch(gateway + '/mcp', {
    method: 'POST', signal: controller.signal,
    headers: { Authorization: 'Bearer write', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'add_contact_note', arguments: { contactId: 'contact', body: 'fixture' } } }),
  });
  await start.promise;
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await closed.promise;
  release.resolve();
  assert.equal((await completion.promise).reason, 'client_disconnected');
  assert.equal(delegated, 0);
});
