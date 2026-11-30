import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';

type Identity = { id: string; email: string; role: string; orgId: string; tv: number };
export type Operation = { method: string; url: string };
type Actor = 'human' | 'worker';

// Credentials only travel from the MCP handler to this process over loopback.
export const restSecrets = { key: randomBytes(32).toString('hex'), peer: randomBytes(32).toString('hex') };

const purpose = 'zalocrm-mcp-rest';
const lifetime = 30;

export function matchesSecret(actual: unknown, expected: string) {
  if (typeof actual !== 'string') return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function issueCredential(key: string, identity: Identity, operation: Operation, actor: Actor, clientId: string) {
  return jwt.sign({ ...identity, operation, actor, clientId }, key, {
    algorithm: 'HS256', issuer: purpose, audience: purpose, expiresIn: lifetime, jwtid: randomUUID(),
  });
}

export async function verifyCredential(
  key: string,
  token: string,
  operation: Operation,
  consume: (nonce: string) => Promise<boolean>,
) {
  let decoded: jwt.JwtPayload | string;
  try {
    decoded = jwt.verify(token, key, { algorithms: ['HS256'], issuer: purpose, audience: purpose, maxAge: lifetime });
  } catch {
    return null;
  }
  if (typeof decoded === 'string' || !decoded.jti || decoded.operation?.method !== operation.method ||
    decoded.operation?.url !== operation.url || !(await consume(decoded.jti))) return null;
  const { id, email, role, orgId, tv, actor, clientId } = decoded as Identity & { actor: Actor; clientId: string };
  return { id, email, role, orgId, tv, actor, clientId };
}
