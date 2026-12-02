import { createHmac } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from '../../config/index.js';
import type { PrincipalClaim } from '../auth/current-principal.js';

export const mcpWebProofCookie = 'zcrm_mcp_web_proof';
const audience = 'zalocrm-mcp-web-approval';
const proofKey = createHmac('sha256', config.jwtSecret).update(audience).digest();

export function signMcpWebProof(claim: PrincipalClaim, expiresAt: Date) {
  const { id, orgId, sid, tv } = claim;
  return jwt.sign({ id, orgId, sid, tv, exp: Math.floor(expiresAt.getTime() / 1000) }, proofKey, {
    audience, algorithm: 'HS256',
  });
}

function setCookie(reply: FastifyReply, value: string, maxAge: number) {
  const secure = config.isProduction || (config.nodeEnv !== 'test' && config.appUrl.startsWith('https://'));
  const cookie = [
    `${mcpWebProofCookie}=${value}`,
    'Path=/api/v1/settings/mcp/approvals',
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (secure) cookie.push('Secure');
  reply.header('Set-Cookie', cookie.join('; '));
}

export function setMcpWebProof(reply: FastifyReply, claim: PrincipalClaim, expiresAt: Date) {
  const proof = signMcpWebProof(claim, expiresAt);
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  setCookie(reply, proof, maxAge);
}

export function clearMcpWebProof(reply: FastifyReply) {
  setCookie(reply, '', 0);
}

export function hasMcpWebProof(request: FastifyRequest) {
  const prefix = `${mcpWebProofCookie}=`;
  const proof = request.headers.cookie?.split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(prefix))
    ?.slice(prefix.length);
  const actor = request.user;
  if (!proof || !actor?.sid || actor.tv === undefined) return false;
  try {
    const payload = jwt.verify(proof, proofKey, { algorithms: ['HS256'], audience });
    return typeof payload === 'object' &&
      payload.id === actor.id &&
      payload.orgId === actor.orgId &&
      payload.sid === actor.sid &&
      payload.tv === actor.tv;
  } catch {
    return false;
  }
}
