import assert from 'node:assert/strict';
import { get } from 'node:http';
import { isMcpOAuthEnabled, isMcpPatEnabled } from './config/features.js';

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

const oauthEnabled = isMcpOAuthEnabled();
if (oauthEnabled || isMcpPatEnabled()) {
  const discovery = await request('/.well-known/oauth-protected-resource/mcp');
  assert.equal(discovery.status, 200, 'MCP discovery unavailable');
  const meta = await discovery.json() as { authorization_servers?: string[] };
  const metadataPath = '/.well-known/oauth-authorization-server';
  if (oauthEnabled) {
    const issuer = new URL(process.env.MCP_OAUTH_ISSUER || appUrl).origin;
    assert.ok(meta.authorization_servers?.includes(issuer), 'MCP metadata points to a different issuer');
    // The local probe reaches the container directly, before Nginx supplies the public Host.
    const oauth = process.argv.includes('--public') ? await request(metadataPath) :
      await new Promise<Response>((resolve, reject) => {
        get(new URL(metadataPath, origin), {
          headers: { host: new URL(issuer).host }, signal: AbortSignal.timeout(10000),
        }, async (res) => {
          try {
            const chunks: Buffer[] = [];
            for await (const chunk of res) chunks.push(chunk);
            resolve(new Response(Buffer.concat(chunks).toString(), { status: res.statusCode }));
          } catch (error) { reject(error); }
        }).on('error', reject);
      });
    assert.equal(oauth.status, 200, 'OAuth issuer metadata unavailable');
    assert.ok((await oauth.json() as { issuer: string }).issuer === issuer, 'Unexpected OAuth issuer');
  } else {
    assert.equal(meta.authorization_servers, undefined, 'PAT-only MCP must not advertise an OAuth issuer');
    const oauth = await request(metadataPath);
    assert.equal(oauth.status, 404, 'Disabled OAuth issuer must be unavailable');
    await oauth.body?.cancel();
  }
  const response = await request('/mcp', { method: 'POST' });
  assert.equal(response.status, 401, 'MCP must require a bearer credential');
  assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer\b/i, 'MCP bearer challenge missing');
  await response.body?.cancel();
} else {
  const response = await request('/mcp');
  assert.equal(response.status, 404, 'Disabled MCP must be unavailable');
  await response.body?.cancel();
}
