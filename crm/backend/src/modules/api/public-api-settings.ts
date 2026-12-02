import { isOrganizationMcp } from '../mcp-auth/organization-actions.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import type { Action } from '../rbac/permission-types.js';
import {
  findPublicAppointments, isPublicApiScope, issueKey, loadDelegate, principalHasPublicScope,
  publicApiCredentialSelect, publicContactWhere, publicConversationWhere, publicNickWhere,
  type Allowlist, type Credential, type Principal, type PublicApiScope,
} from './public-api-access.js';

const settingsPath = '/api/v1/settings/api-key';
const idFields = ['contactIds', 'conversationIds', 'appointmentIds', 'zaloAccountIds'] as const;
type IssueRequest = Omit<Allowlist, 'orgId'> & {
  name: string;
  expiresAt: Date;
  scopes: PublicApiScope[];
  delegatedUserId: string | null;
};

function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/\s|[\u0000-\u001f]/u.test(value);
}

function parseIssueRequest(input: unknown): IssueRequest | null {
  if (!input || typeof input !== 'object') return null;
  const body = input as Record<string, unknown>;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const expiresAt = typeof body.expiresAt === 'string' ? new Date(body.expiresAt) : new Date(NaN);
  if (!name || name.length > 120 || !(expiresAt.getTime() > Date.now())) return null;
  if (!Array.isArray(body.scopes) || body.scopes.length === 0 ||
      !body.scopes.every((value) => typeof value === 'string' && isPublicApiScope(value))) return null;

  const delegatedUserId = body.delegatedUserId ?? null;
  if (delegatedUserId !== null && !isRecordId(delegatedUserId)) return null;
  const scopes = [...new Set<PublicApiScope>(body.scopes)];
  const list = { contactIds: [], conversationIds: [], appointmentIds: [], zaloAccountIds: [] } as Omit<Allowlist, 'orgId'>;
  for (const field of idFields) {
    const ids = body[field] ?? [];
    if (!Array.isArray(ids) || ids.length > 200 || !ids.every(isRecordId)) return null;
    list[field] = [...new Set(ids)];
  }

  if (scopes.some((scope) => ['contacts:read', 'contacts:edit', 'appointments:read', 'appointments:create'].includes(scope)) &&
      list.contactIds.length === 0) return null;
  if (scopes.some((scope) => ['conversations:read', 'messages:read', 'messages:send'].includes(scope)) &&
      (!list.conversationIds.length || !list.zaloAccountIds.length)) return null;
  if (scopes.includes('appointments:read') && !list.appointmentIds.length) return null;

  return { name, expiresAt, delegatedUserId, scopes, ...list };
}

async function canGrantAllowlist(list: Allowlist, principal: Principal, scopes: PublicApiScope[]) {
  const mayUse = await Promise.all(scopes.map((scope) => principalHasPublicScope(principal, scope)));
  if (mayUse.some((allowed) => !allowed)) return false;

  const contacts = await publicContactWhere(list, principal, scopes.includes('contacts:edit'));
  const conversations = await publicConversationWhere(list, principal, scopes.includes('messages:send'));
  const accounts = publicNickWhere(list, principal, scopes.includes('messages:send'));
  const [contactCount, conversationCount, appointments, accountCount] = await Promise.all([
    list.contactIds.length ? prisma.contact.count({ where: contacts }) : 0,
    list.conversationIds.length ? prisma.conversation.count({ where: conversations }) : 0,
    list.appointmentIds.length ? findPublicAppointments(list, principal, {}, list.appointmentIds.length) : [],
    list.zaloAccountIds.length ? prisma.zaloAccount.count({ where: { ...accounts, archivedAt: null } }) : 0,
  ]);
  return contactCount === list.contactIds.length && conversationCount === list.conversationIds.length &&
    appointments.length === list.appointmentIds.length && accountCount === list.zaloAccountIds.length;
}

function auditData(user: Principal, action: string, credential: Pick<Credential, 'id' | 'fingerprint' | 'scopes'>) {
  return {
    orgId: user.orgId, userId: user.id, category: 'admin', actorType: 'user',
    entityType: 'public_api_credential', entityId: credential.id, action: `public_api.${action}`,
    details: { fingerprint: credential.fingerprint, scopes: credential.scopes },
  };
}

function settingsPreHandler(action: Action) {
  return [
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (action !== 'access' && isOrganizationMcp(request)) return reply.code(403).send({ code: 'USE_WEB_FOR_API_KEY' });
      if ((action !== 'access' || !isOrganizationMcp(request)) && (request.user?.typ !== 'access' || !request.user.sid)) {
        return reply.status(403).send({ error: 'A signed-in CRM session is required' });
      }
    },
    requireGrant('public_api', action),
  ];
}

export async function publicApiStatus(orgId: string) {
  const active = await prisma.publicApiCredential.findFirst({
    where: { orgId, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { updatedAt: 'desc' }, select: { updatedAt: true },
  });
  return { configured: !!active, updatedAt: active?.updatedAt ?? null };
}

export function publicApiSettings(app: FastifyInstance) {
  app.get(settingsPath, { preHandler: settingsPreHandler('access') }, async (request, reply) => {
    try {
      const { orgId } = request.user!;
      reply.header('Cache-Control', 'no-store');
      if (isOrganizationMcp(request)) return await publicApiStatus(orgId);
      const [credentials, legacy] = await Promise.all([
        prisma.publicApiCredential.findMany({
          where: { orgId }, select: publicApiCredentialSelect, orderBy: { createdAt: 'desc' },
        }),
        prisma.appSetting.findFirst({
          where: { orgId, settingKey: 'public_api_key', valuePlain: { not: null } },
          select: { id: true },
        }),
      ]);
      return { credentials, hasLegacyKey: !!legacy };
    } catch {
      logger.error('[public-api] Failed to list credentials');
      return reply.status(500).send({ error: 'Failed to list API credentials' });
    }
  });

  app.post(`${settingsPath}/generate`, { preHandler: settingsPreHandler('create') }, async (request, reply) => {
    try {
      const actor = request.user!;
      const input = parseIssueRequest(request.body);
      if (!input) return reply.status(400).send({ error: 'A name, scopes, approved IDs and a future expiry are required' });

      const approved = { orgId: actor.orgId, ...input };
      if (!(await canGrantAllowlist(approved, actor, input.scopes))) {
        return reply.status(400).send({ error: 'Scope or resource unavailable for this credential' });
      }
      if (input.delegatedUserId) {
        const delegate = await loadDelegate(actor.orgId, input.delegatedUserId);
        if (!delegate || !(await canGrantAllowlist(approved, delegate, input.scopes))) {
          return reply.status(400).send({ error: 'Scope or resource unavailable for this credential' });
        }
      }

      const { key, ...verification } = issueKey();
      const credential = await tenantTransaction(async (tx) => {
        const created = await tx.publicApiCredential.create({
          data: { ...approved, ...verification }, select: publicApiCredentialSelect,
        });
        await tx.activityLog.create({ data: auditData(actor, 'issue', created) });
        return created;
      });
      return reply.header('Cache-Control', 'no-store').status(201).send({ key, credential });
    } catch {
      logger.error('[public-api] Failed to issue credential');
      return reply.status(500).send({ error: 'Failed to issue API credential' });
    }
  });

  app.post<{ Params: { id: string } }>(`${settingsPath}/:id/rotate`, { preHandler: settingsPreHandler('edit') }, async (request, reply) => {
    try {
      const actor = request.user!;
      const where = { id: request.params.id, orgId: actor.orgId, revokedAt: null, expiresAt: { gt: new Date() } };
      const existing = await prisma.publicApiCredential.findFirst({ where, select: { ...publicApiCredentialSelect, keyHash: true } });
      if (!existing) return reply.status(404).send({ error: 'Active API credential not found' });
      if (existing.scopes.length === 0 || !existing.scopes.every(isPublicApiScope) ||
          !(await canGrantAllowlist(existing, actor, existing.scopes))) {
        return reply.status(403).send({ error: 'The credential scope is unavailable to this user' });
      }
      const { key, ...verification } = issueKey();
      const credential = await tenantTransaction(async (tx) => {
        const [rotated] = await tx.publicApiCredential.updateManyAndReturn({
          where: { ...where, keyHash: existing.keyHash }, data: verification, select: publicApiCredentialSelect,
        });
        if (rotated) await tx.activityLog.create({ data: auditData(actor, 'rotate', rotated) });
        return rotated;
      });
      if (!credential) return reply.status(409).send({ error: 'API credential changed during rotation' });
      return reply.header('Cache-Control', 'no-store').send({ key, credential });
    } catch {
      logger.error('[public-api] Failed to rotate credential');
      return reply.status(500).send({ error: 'Failed to rotate API credential' });
    }
  });

  app.delete<{ Params: { id: string } }>(`${settingsPath}/:id`, { preHandler: settingsPreHandler('delete') }, async (request, reply) => {
    try {
      const actor = request.user!;
      const revoked = await tenantTransaction(async (tx) => {
        const [credential] = await tx.publicApiCredential.updateManyAndReturn({
          where: { id: request.params.id, orgId: actor.orgId, revokedAt: null },
          data: { revokedAt: new Date() }, select: publicApiCredentialSelect,
        });
        if (credential) await tx.activityLog.create({ data: auditData(actor, 'revoke', credential) });
        return credential;
      });
      if (!revoked) return reply.status(404).send({ error: 'Active API credential not found' });
      return reply.status(204).send();
    } catch {
      logger.error('[public-api] Failed to revoke credential');
      return reply.status(500).send({ error: 'Failed to revoke API credential' });
    }
  });
}
