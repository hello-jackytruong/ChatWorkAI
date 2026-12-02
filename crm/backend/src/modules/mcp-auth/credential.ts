import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { McpScope } from './provider.js';

export type CredentialIdentity = { id: string; email: string; role: string; orgId: string; tv: number; sid?: string };
export type Operation = { method: string; url: string; traceId?: string; tool?: string };
type CredentialMetadata = {
  connectionId?: string;
  generation?: number;
  traceId?: string;
  toolAttemptId?: string;
  scope?: McpScope;
  tool?: string;
  approvalId?: string;
  serviceToken?: boolean;
};
export const mcpTraceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type CredentialActor = 'human' | 'worker' | 'stdio' | 'pat' | 'internal';

// Credentials only travel from the MCP handler to this process over loopback.
export const restSecrets = { key: randomBytes(32).toString('hex'), peer: randomBytes(32).toString('hex') };

const purpose = 'zalocrm-mcp-rest';
const lifetime = 30;

export function matchesSecret(actual: unknown, expected: string) {
  if (typeof actual !== 'string') return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function issueCredential(key: string, identity: CredentialIdentity, operation: Operation, actor: CredentialActor, clientId: string, metadata: CredentialMetadata = {}) {
  const { id, orgId, role, email, tv, sid } = identity;
  return jwt.sign({ id, orgId, role, email, tv, sid, operation: { method: operation.method, url: operation.url }, actor, clientId, ...metadata }, key, {
    algorithm: 'HS256', issuer: purpose, audience: purpose, expiresIn: lifetime, jwtid: randomUUID(),
  });
}

export async function verifyCredential(
  key: string,
  token: string,
  operation: Operation,
  consume: (nonce: string) => Promise<boolean>,
  transport: 'http' | 'stdio' = 'http',
) {
  let decoded: jwt.JwtPayload | string;
  try {
    decoded = jwt.verify(token, key, { algorithms: ['HS256'], issuer: purpose, audience: purpose, maxAge: lifetime });
  } catch {
    return null;
  }
  if (typeof decoded === 'string' || !decoded.jti || decoded.operation?.method !== operation.method ||
    decoded.operation?.url !== operation.url ||
    (transport === 'stdio' ? decoded.actor !== 'stdio' || !decoded.sid : !['human', 'worker', 'pat', 'internal'].includes(decoded.actor)) ||
    (decoded.actor === 'internal' && !decoded.sid) ||
    !(await consume(decoded.jti))) return null;
  const { id, email, role, orgId, tv, sid, actor, clientId, connectionId, generation, traceId, toolAttemptId, scope, tool, approvalId, serviceToken } =
    decoded as CredentialIdentity & CredentialMetadata & { actor: CredentialActor; clientId: string };
  return { id, email, role, orgId, tv, sid, actor, clientId, connectionId, generation, traceId, toolAttemptId, scope, tool, approvalId, serviceToken };
}
