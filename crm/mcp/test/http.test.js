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
