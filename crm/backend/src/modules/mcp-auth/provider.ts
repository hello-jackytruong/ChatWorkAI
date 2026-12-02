import { createHash, createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Provider, { errors, type Configuration, type ClientMetadata } from 'oidc-provider';
import type { Redis } from 'ioredis';
import { matchesSecret } from './credential.js';
import { normalizePhone } from '../../shared/utils/phone.js';
import { escapeHtml, html, interactionForm } from './interaction-page.js';
import { logger } from '../../shared/utils/logger.js';
import { redisAdapter } from './redis-adapter.js';
import type { JwtPayload } from '../auth/auth-service.js';

export const scopes = ['crm:read', 'crm:write', 'group:admin', 'crm:admin'] as const;
export type McpScope = typeof scopes[number];
type Worker = { userId: string; orgId: string; scopes: McpScope[]; chatbot?:boolean };
export type CimdClient = { clientId: string; redirectUris: string[]; name: string; jwksUri?: string };
export type PilotClient = ClientMetadata & { worker?: Worker };
type IdentityServices = {
  authenticate: (identifier: string, password: string) => Promise<JwtPayload>;
  findIdentity: (userId: string) => Promise<JwtPayload | null>;
};

type Options = IdentityServices & {
  issuer: string;
  resource: string;
  redis: Redis;
  clients: PilotClient[];
  cimdClients?: CimdClient[];
  fetch?: Configuration['fetch'];
  cookieKey: string;
  jwks: NonNullable<Configuration['jwks']>;
  prefix?: string;
};

async function formBody(req: IncomingMessage) {
  if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) { req.resume(); return null; }
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

export function createOAuthProvider(options: Options) {
  const { issuer, resource, redis } = options;
  const issuerUrl = new URL(issuer);
  const secure = issuerUrl.protocol === 'https:';
  const prefix = options.prefix ?? 'mcp-oauth:' + createHash('sha256').update(issuer).digest('hex') + ':';
  const workers = new Map(options.clients.flatMap(({ client_id, worker }) => worker ? [[client_id, worker] as const] : []));
  const clients = options.clients.map(({ worker, ...client }) => ({
    ...client, ...(worker ? { scope: worker.scopes.join(' ') } : {}),
  }));
  const registered = new Map(clients.map((client) => [client.client_id, client]));
  const cimd = new Map(options.cimdClients?.map((client) => [client.clientId, client]));
  const fetchDocument = options.fetch ?? globalThis.fetch;

  async function currentHuman(accountId: string) {
    const [id, orgId, version] = accountId.split(':');
    if (!id || !orgId || !/^\d+$/.test(version ?? '')) return null;
    const identity = await options.findIdentity(id);
    return identity && identity.orgId === orgId && identity.tv === Number(version) ? identity : null;
  }

  const provider = new Provider(issuer, {
    adapter: redisAdapter(redis, prefix),
    clients,
    jwks: options.jwks,
    // Limit provider egress to the exact metadata and signing key URLs of approved clients.
    fetch: async (url, init) => {
      const address = String(url);
      if (!cimd.has(address) && ![...cimd.values()].some((entry) => entry.jwksUri === address)) {
        throw new Error('Unapproved OAuth client metadata URL');
      }
      const response = await fetchDocument(url, { ...init, redirect: 'error' });
      if (!cimd.has(address) || !response.ok) return response;
      // A CIMD may advertise additional grants implemented by other issuers.
      // This issuer accepts code/refresh for interactive clients only.
      const reader = response.body?.getReader();
      if (!reader) throw new Error('OAuth client metadata response is empty');
      const bytes = Buffer.alloc(5120);
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length > bytes.length - size) {
          await reader.cancel();
          throw new Error('OAuth client metadata response is too large');
        }
        bytes.set(value, size);
        size += value.length;
      }
      const metadata = JSON.parse(bytes.subarray(0, size).toString()) as { grant_types?: string[] };
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Invalid OAuth client metadata');
      if (Array.isArray(metadata.grant_types)) {
        metadata.grant_types = metadata.grant_types.filter((grant) =>
          typeof grant !== 'string' || grant === 'authorization_code' || grant === 'refresh_token');
      }
      return new Response(JSON.stringify(metadata), { status: response.status, headers: {
        'Content-Type': 'application/json',
        'Cache-Control': response.headers.get('Cache-Control') ?? 'max-age=30',
      } });
    },
    cookies: {
      keys: [options.cookieKey],
      short: { httpOnly: true, sameSite: 'lax', signed: true, secure },
      long: { httpOnly: true, sameSite: 'lax', signed: true, secure },
    },
    scopes: ['openid', 'offline_access', ...scopes],
    pkce: { required: () => true },
    interactions: { url: (_ctx, interaction) => '/interaction/' + interaction.uid },
    findAccount: async (_ctx, accountId) => {
      if (!await currentHuman(accountId)) return undefined;
      return { accountId, claims: async () => ({ sub: accountId }) };
    },
    ttl: {
      AccessToken: 300, ClientCredentials: 300, AuthorizationCode: 60, IdToken: 300,
      Interaction: 600, Session: 28800, RefreshToken: 604800, Grant: 604800,
    },
    rotateRefreshToken: true,
    issueRefreshToken: (_ctx, client, code) => client.grantTypeAllowed('refresh_token') &&
      (code.scopes.has('offline_access') || cimd.has(client.clientId)),
    features: {
      devInteractions: { enabled: false },
      dPoP: { enabled: false },
      clientIdMetadataDocument: {
        enabled: cimd.size > 0,
        ack: 'draft-03',
        allowFetch: (_ctx, clientId) => cimd.has(clientId),
        allowClient: (_ctx, client) => {
          const allowed = cimd.get(client.clientId);
          return !!allowed && !!client.redirectUris?.length &&
            client.redirectUris.every((redirect) => allowed.redirectUris.includes(redirect)) &&
            !client.sectorIdentifierUri && !client.requestUris &&
            (client.clientAuthMethod === 'none' ||
              (client.clientAuthMethod === 'private_key_jwt' && !!allowed.jwksUri && client.jwksUri === allowed.jwksUri));
        },
      },
      clientCredentials: { enabled: true },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, requested, client) => {
          if (requested !== resource) throw new errors.InvalidTarget('Unknown resource');
          return { scope: (workers.get(client.clientId)?.scopes ?? scopes).join(' '), audience: resource, accessTokenFormat: 'opaque' };
        },
      },
    },
  });
  provider.proxy = secure;
  provider.use(async (ctx, next) => {
    if (ctx.method === 'GET' && ctx.path === provider.pathFor('authorization')) {
      // A password change invalidates the CRM identity bound to this browser session.
      const session = await provider.Session.get(ctx);
      if (session.accountId && !await currentHuman(session.accountId)) await session.destroy();
    }
    await next();
  });
  const callback = provider.callback();

  async function interaction(req: IncomingMessage, res: ServerResponse, uid: string) {
    if (req.method !== 'GET' && req.method !== 'POST') return html(res, 405, '<h1>Phương thức không hỗ trợ</h1>');
    const detail = await provider.interactionDetails(req, res);
    if (detail.uid !== uid) return html(res, 400, '<h1>Phiên đăng nhập không hợp lệ</h1>');
    const clientId = String(detail.params.client_id);
    const clientName = registered.get(clientId)?.client_name ?? cimd.get(clientId)?.name ?? (registered.has(clientId) ? clientId : null);
    if (!clientName || workers.has(clientId)) return html(res, 400, '<h1>Ứng dụng không hợp lệ</h1>');
    const prompt = detail.prompt.name;
    const csrf = createHmac('sha256', options.cookieKey).update(uid + ':' + prompt).digest('base64url');
    if (prompt !== 'login' && prompt !== 'consent') return html(res, 400, '<h1>Yêu cầu đăng nhập không được hỗ trợ</h1>');
    const renderForm = (status: number, error?: string) => html(
      res, status, interactionForm(clientName, prompt, csrf, String(detail.params.scope ?? ''), cimd.has(clientId), error),
    );
    if (req.method === 'GET') return renderForm(200);
    const form = await formBody(req);
    if ((req.headers.origin && req.headers.origin !== issuerUrl.origin) || !form || !matchesSecret(form.get('csrf'), csrf)) {
      return html(res, 403, '<h1>Yêu cầu không hợp lệ</h1>');
    }
    async function finish(result: Parameters<typeof provider.interactionResult>[2], mergeWithLastSubmission: boolean) {
      const resume = new URL(await provider.interactionResult(req, res, result, { mergeWithLastSubmission }), issuerUrl);
      if (resume.origin !== issuerUrl.origin) throw new Error('Invalid OAuth resume origin');
      // Start a new navigation so the external callback is not part of the form-action CSP redirect chain.
      res.setHeader('Refresh', '0; url=' + resume.href);
      return html(res, 200, '<h1>Đang chuyển trang…</h1><a href="' + escapeHtml(resume.href) +
        '">Tiếp tục nếu trình duyệt chưa tự chuyển</a>');
    }
    const action = form.get('action');
    if (action === 'deny') {
      return finish({ error: 'access_denied', error_description: 'The user declined access' }, false);
    }
    if (prompt === 'login' && action === 'login') {
      const identifier = form.get('identifier')?.trim() ?? '';
      const password = form.get('password') ?? '';
      if (!identifier || identifier.length > 254 || !password || password.length > 256) {
        return renderForm(400, 'Nhập email hoặc số điện thoại và mật khẩu hợp lệ.');
      }
      const loginKey = identifier.includes('@') ? identifier.toLowerCase() : normalizePhone(identifier) ?? identifier.toLowerCase();
      const rateKey = prefix + 'login-rate:' + createHmac('sha256', options.cookieKey).update(loginKey).digest('hex');
      const count = await redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],300) end; return n",
        1, rateKey,
      );
      if (Number(count) > 10) return html(res, 429, '<h1>Thử lại sau 5 phút</h1>');
      let identity: JwtPayload;
      try { identity = await options.authenticate(identifier, password); }
      catch (error) {
        if (![400, 401].includes((error as { statusCode?: number }).statusCode ?? 0)) throw error;
        return renderForm(401, 'Email, số điện thoại hoặc mật khẩu không đúng.');
      }
      const active = await currentHuman([identity.id, identity.orgId, identity.tv].join(':'));
      if (!active) return html(res, 403, '<h1>Hãy hoàn tất thiết lập mật khẩu trong ZaloCRM trước khi kết nối</h1>');
      await redis.del(rateKey);
      return finish({ login: { accountId: [active.id, active.orgId, active.tv].join(':') } }, false);
    }
    const accountId = detail.session?.accountId;
    if (prompt !== 'consent' || action !== 'allow' || !accountId || !await currentHuman(accountId)) {
      return html(res, 403, '<h1>Yêu cầu cấp quyền không hợp lệ</h1>');
    }
    const grant = detail.grantId ? await provider.Grant.find(detail.grantId) : new provider.Grant({ accountId, clientId });
    if (!grant || grant.accountId !== accountId || grant.clientId !== clientId) return html(res, 403, '<h1>Quyền không hợp lệ</h1>');
    const extra = detail.prompt.details as { missingOIDCScope?: string[]; missingOIDCClaims?: string[]; missingResourceScopes?: Record<string, string[]> };
    if (extra.missingOIDCScope?.length) grant.addOIDCScope(extra.missingOIDCScope.join(' '));
    if (extra.missingOIDCClaims?.length) grant.addOIDCClaims(extra.missingOIDCClaims);
    const missing = extra.missingResourceScopes?.[resource];
    if (missing?.length) grant.addResourceScope(resource, missing.join(' '));
    const grantId = await grant.save();
    return finish({ consent: { grantId } }, true);
  }

  function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.host !== issuerUrl.host) return html(res, 400, '<h1>Địa chỉ issuer không hợp lệ</h1>');
    // The private issuer listener is reached only through the configured HTTPS edge.
    req.headers['x-forwarded-proto'] = issuerUrl.protocol.slice(0, -1);
    delete req.headers['x-forwarded-host'];
    const pathname = req.url?.split('?')[0];
    const uid = /^\/interaction\/([\w-]+)$/.exec(pathname ?? '')?.[1];
    if (uid) {
      void interaction(req, res, uid).catch((error: unknown) => {
        if (res.headersSent) return res.end();
        if (error instanceof errors.SessionNotFound) {
          return html(res, 410, '<h1>Phiên cấp quyền đã kết thúc</h1>' +
            '<p>Quay lại ứng dụng đã mở trang này để kiểm tra kết nối. Nếu ứng dụng vẫn yêu cầu đăng nhập, hãy chọn Kết nối để mở phiên mới.</p>');
        }
        logger.warn('[mcp-oauth] Interaction failed', { method: req.method, type: error instanceof Error ? error.name : 'UnknownError' });
        return html(res, 503, '<h1>Dịch vụ xác thực tạm thời không khả dụng</h1>' +
          '<p>Quay lại ứng dụng đã mở trang này và thử kết nối lại sau.</p>');
      });
      return;
    }
    void callback(req, res).catch(() => {
      if (!res.headersSent) html(res, 503, '<h1>Dịch vụ xác thực không khả dụng</h1>');
      else res.end();
    });
  }

  async function exchange(value: string) {
    const access = await provider.AccessToken.find(value);
    const token = access ?? await provider.ClientCredentials.find(value);
    if (!token || token.isExpired || token.tokenType !== 'Bearer' || token.aud !== resource || !token.clientId || (!registered.has(token.clientId) && !cimd.has(token.clientId))) return null;
    const worker = workers.get(token.clientId);
    let identity;
    if (access) {
      if (!access.accountId || !access.grantId || worker) return null;
      const grant = await provider.Grant.find(access.grantId);
      if (!grant || grant.accountId !== access.accountId || grant.clientId !== access.clientId) return null;
      identity = await currentHuman(access.accountId);
    } else {
      if (!worker) return null;
      identity = await options.findIdentity(worker.userId);
      if (!identity || identity.orgId !== worker.orgId) return null;
    }
    if (!identity) return null;
    const authorizedScopes = (worker?.scopes ?? scopes).filter((scope) => token.scopes.has(scope));
    if (!authorizedScopes.length) return null;
    return { identity, scopes: authorizedScopes, clientId: token.clientId, ...(worker?.chatbot ? {chatbot:true} : {}), actor: access ? 'human' as const : 'worker' as const };
  }

  return { provider, handle, exchange };
}
