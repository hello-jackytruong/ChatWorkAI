import assert from 'node:assert/strict';
import { isMcpOAuthEnabled } from './config/features.js';

const appUrl = process.env.APP_URL;
assert.ok(appUrl && process.env.CRM_RELEASE_ID, 'Missing APP_URL or release ID');
const origin = new URL(process.argv.includes('--public') ? appUrl : 'http://127.0.0.1:3000');
const request = (path: string, options?: RequestInit) => fetch(new URL(path, origin), {
  signal: AbortSignal.timeout(10000),
  redirect: 'error',
  ...options,
});

const home = await request('/');
assert.equal(home.status, 200, 'CRM web UI unavailable');
assert.match(home.headers.get('content-type') ?? '', /^text\/html/, 'CRM UI did not return HTML');
await home.body?.cancel();

const health = await request('/health');
assert.equal(health.status, 200, 'CRM health endpoint unavailable');
const status = await health.json() as { status: string; db: string; release: string };
assert.equal(status.status, 'ok', 'CRM is unhealthy');
assert.equal(status.db, 'connected', 'PostgreSQL is unavailable');
assert.ok(status.release === process.env.CRM_RELEASE_ID, 'Traffic did not reach the expected release');

if (isMcpOAuthEnabled()) {
  const discovery = await request('/.well-known/oauth-protected-resource/mcp');
  assert.equal(discovery.status, 200, 'MCP discovery unavailable');
  const meta = await discovery.json() as { authorization_servers: string[] };
  const issuer = new URL(process.env.MCP_OAUTH_ISSUER || appUrl).origin;
  assert.ok(meta.authorization_servers.includes(issuer), 'MCP metadata points to a different issuer');
  const oauth = await request('/.well-known/oauth-authorization-server');
  assert.equal(oauth.status, 200, 'OAuth issuer metadata unavailable');
  assert.ok((await oauth.json() as { issuer: string }).issuer === issuer, 'Unexpected OAuth issuer');
  const response = await request('/mcp', { method: 'POST' });
  assert.equal(response.status, 401, 'MCP must require OAuth');
  assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer\b/i, 'MCP OAuth challenge missing');
  await response.body?.cancel();
} else {
  const response = await request('/mcp');
  assert.equal(response.status, 404, 'Disabled MCP must be unavailable');
  await response.body?.cancel();
}
