import { randomUUID } from 'node:crypto';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';
import { decryptToken, encryptToken } from '../../integrations/_shared/token-encryption.util.js';
import { validateConnectedEndpoint } from '../engine/connected-transport.js';
import { check, field, found, revision, rows, sql, type Tx } from './db.js';
import type { Viewer } from './scope.js';

const prefix = 'org-';
const table = sql`chatbot_mcp_connections c LEFT JOIN chatbot_mcp_secrets s
  ON s.org_id=c.org_id AND s.id=c.secret_ref AND s.endpoint=c.endpoint AND s.revoked_at IS NULL`;
const columns = sql`c.id,c.name,c.endpoint AS url,c.secret_ref AS "secretRef",c.read_only_tools AS "readOnlyTools",
  c.revision,c.enabled,(c.secret_ref IS NULL OR s.id IS NOT NULL) AS "credentialReady"`;
function endpoint(value: unknown) {
  const raw = field(value, 2048, true);
  try {
    return validateConnectedEndpoint(raw);
  } catch {
    check(false, 'Đích kết nối MCP phải là tên miền HTTPS công khai.');
  }
}
type Connection = {
  id: string; name: string; url: string; secretRef: string | null;
  readOnlyTools: string[]; revision: number; enabled: boolean; credentialReady: boolean;
};

async function connectionSchemaReady(tx?: Tx) {
  const [schema] = await rows<{ ready: boolean }>(sql`SELECT to_regclass('chatbot_mcp_connections') IS NOT NULL ready`, tx);
  return schema.ready;
}
async function requireConnectionSchema() {
  check(await connectionSchemaReady(), 'Lược đồ kết nối MCP chưa sẵn sàng.', 503);
}
export async function listOrganizationConnections(orgId: string, tx?: Tx) {
  // Existing web configuration remains available while the additive migration rolls out.
  if (!await connectionSchemaReady(tx)) return [];
  return rows<Connection>(sql`SELECT ${columns} FROM ${table} WHERE c.org_id=${orgId} ORDER BY c.name,c.id`, tx);
}
export async function connectionCredential(orgId: string, id: string, expected: number) {
  const [result] = await rows<Connection & { ciphertext: string | null }>(sql`
    SELECT ${columns},s.ciphertext FROM ${table}
    WHERE c.org_id=${orgId} AND c.id=${id} AND c.revision=${expected} AND c.enabled`);
  if (!result?.credentialReady) throw new Error('mcp_connection_revoked');
  try {
    return result.ciphertext ? decryptToken(result.ciphertext) : undefined;
  } catch {
    throw new Error('mcp_credential_unavailable');
  }
}
export async function saveOrganizationConnection(v: Viewer, body: Record<string, unknown>, id?: string) {
  check(v.canManageMcp, 'Cần quyền chỉnh sửa kết nối MCP.', 403);
  await requireConnectionSchema();
  check(Object.keys(body).every(key => ['expectedRevision', 'name', 'url', 'secretRef', 'readOnlyTools', 'enabled'].includes(key)),
    'Thiết lập kết nối không được hỗ trợ.');
  return tenantTransaction(async tx => {
    const org = v.orgId;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'chatbot-mcp-config/' + org},0))`;
    const options = await listOrganizationConnections(org, tx);
    const prior = id ? found(options.find(connection => connection.id === id)) : undefined;
    if (prior) revision(body.expectedRevision, prior.revision);
    else check(options.length < 20, 'Đã đạt giới hạn kết nối MCP.', 429);
    if (v.patNickScope) {
      check(prior && !Object.hasOwn(body, 'url') && !Object.hasOwn(body, 'secretRef') &&
        body.enabled !== true && (!prior.enabled || !Object.hasOwn(body, 'readOnlyTools')),
        'Đổi điểm kết nối, thông tin xác thực hoặc bật công cụ trong CRM.', 403);
    }
    const merged = { ...prior, ...body };
    const name = field(merged.name, 160, true);
    const url = endpoint(merged.url);
    const secretRef = field(merged.secretRef, 160) || null;
    const enabled = merged.enabled === undefined ? true : merged.enabled;
    const tools = merged.readOnlyTools;
    check(typeof enabled === 'boolean' && Array.isArray(tools) && tools.length >= 1 && tools.length <= 32 &&
      tools.every(t => typeof t === 'string' && /^[\w.-]{1,128}$/.test(t)), 'Cấu hình công cụ MCP không hợp lệ.');
    const readOnlyTools = [...new Set<string>(tools)];
    if (secretRef && enabled) {
      const [valid] = await rows(sql`SELECT id FROM chatbot_mcp_secrets
        WHERE org_id=${org} AND id=${secretRef} AND endpoint=${url} AND revoked_at IS NULL`, tx);
      check(valid, 'Tham chiếu bí mật chưa dùng được cho điểm kết nối này.');
    } else if (secretRef && secretRef !== prior?.secretRef) {
      const [valid] = await rows(sql`SELECT id FROM chatbot_mcp_secrets WHERE org_id=${org} AND id=${secretRef} AND endpoint=${url}`, tx);
      check(valid, 'Tham chiếu bí mật chưa dùng được cho điểm kết nối này.');
    }
    const connectionId = id ?? prefix + randomUUID();
    await tx.$executeRaw`INSERT INTO chatbot_mcp_connections(id,org_id,name,endpoint,secret_ref,read_only_tools,enabled)
      VALUES(${connectionId},${org},${name},${url},${secretRef},${readOnlyTools}::text[],${enabled})
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,endpoint=excluded.endpoint,secret_ref=excluded.secret_ref,
        read_only_tools=excluded.read_only_tools,enabled=excluded.enabled,revision=chatbot_mcp_connections.revision+1
      WHERE chatbot_mcp_connections.org_id=excluded.org_id`;
    const [connection] = await rows<Connection>(sql`SELECT ${columns} FROM ${table} WHERE c.org_id=${org} AND c.id=${connectionId}`, tx);
    return found(connection);
  });
}

/** Credential values only enter through the signed-in CRM credential route. */
export async function createConnectionSecret(v: Viewer, body: Record<string, unknown>) {
  check(v.canManageMcp, 'Cần quyền chỉnh sửa kết nối MCP.', 403);
  await requireConnectionSchema();
  const url = endpoint(body.url);
  const token = field(body.token, 4096, true);
  check(/^[A-Za-z0-9._~+/=-]+$/.test(token), 'Bearer token không hợp lệ.');
  let ciphertext: string;
  try {
    ciphertext = encryptToken(token);
  } catch {
    throw new Error('chatbot_mcp_secret_encryption_unavailable');
  }
  const id = randomUUID();
  await tenantTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'chatbot-mcp-config/' + v.orgId},0))`;
    const [quota] = await rows<{ count: number }>(sql`SELECT count(*)::int count FROM chatbot_mcp_secrets
      WHERE org_id=${v.orgId} AND revoked_at IS NULL`, tx);
    check(quota.count < 40, 'Đã đạt giới hạn bí mật MCP đang hoạt động.', 429);
    await tx.$executeRaw`INSERT INTO chatbot_mcp_secrets(id,org_id,endpoint,ciphertext) VALUES(${id},${v.orgId},${url},${ciphertext})`;
  });
  return { id, url };
}
export async function revokeConnectionSecret(v: Viewer, id: string) {
  check(v.canManageMcp, 'Cần quyền chỉnh sửa kết nối MCP.', 403);
  await requireConnectionSchema();
  await tenantTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'chatbot-mcp-config/' + v.orgId},0))`;
    found((await rows(sql`UPDATE chatbot_mcp_secrets SET ciphertext=NULL, revoked_at=coalesce(revoked_at,now())
      WHERE org_id=${v.orgId} AND id=${id} RETURNING id`, tx))[0]);
  });
  return { id, revoked: true };
}
export async function consumeConnectionCheck(orgId: string) {
  if (!await connectionSchemaReady()) return;
  const result = await rows(sql`INSERT INTO chatbot_mcp_check_quota(org_id,bucket,attempts)
    VALUES(${orgId},now(),1)
    ON CONFLICT(org_id) DO UPDATE SET
      bucket=CASE WHEN chatbot_mcp_check_quota.bucket<=excluded.bucket-interval '1 minute'
        THEN excluded.bucket ELSE chatbot_mcp_check_quota.bucket END,
      attempts=CASE WHEN chatbot_mcp_check_quota.bucket<=excluded.bucket-interval '1 minute'
        THEN 1 ELSE chatbot_mcp_check_quota.attempts+1 END
    WHERE chatbot_mcp_check_quota.bucket<=excluded.bucket-interval '1 minute' OR chatbot_mcp_check_quota.attempts<10
    RETURNING org_id`);
  check(result.length, 'Đã đạt giới hạn kiểm tra kết nối MCP. Hãy thử lại sau.', 429);
}
