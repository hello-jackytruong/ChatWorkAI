import { createHash, randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { enterTenantContext, runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { contactWriteWhere, getContactScope } from '../contacts/contact-scope.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import type { Action, Resource } from '../rbac/permission-types.js';
import { zaloContentWhere } from '../zalo/zalo-access-middleware.js';

export const publicApiGrants = {
  'contacts:read': ['contact', 'access'],
  'contacts:create': ['contact', 'create'],
  'contacts:edit': ['contact', 'edit'],
  'conversations:read': ['conversation', 'access'],
  'messages:read': ['conversation', 'access'],
  'messages:send': ['conversation', 'edit'],
  'appointments:read': ['appointment', 'access'],
  'appointments:create': ['appointment', 'create'],
} as const satisfies Record<string, readonly [Resource, Action]>;

export type PublicApiScope = keyof typeof publicApiGrants;

export const publicApiCredentialSelect = {
  id: true, orgId: true, name: true, fingerprint: true, scopes: true, contactIds: true, conversationIds: true,
  appointmentIds: true, zaloAccountIds: true, delegatedUserId: true, expiresAt: true,
  revokedAt: true, createdAt: true, updatedAt: true,
} as const satisfies Prisma.PublicApiCredentialSelect;

export type Credential = Prisma.PublicApiCredentialGetPayload<{ select: typeof publicApiCredentialSelect }>;
export type Allowlist = Pick<Credential, 'orgId' | 'contactIds' | 'conversationIds' | 'appointmentIds' | 'zaloAccountIds'>;
export type Principal = { id: string; orgId: string; role: string };
export type PublicApiAccess = { credential: Credential; delegate: Principal | null };

declare module 'fastify' {
  interface FastifyRequest {
    publicApiAccess: PublicApiAccess | null;
  }
}

export function isPublicApiScope(scope: string): scope is PublicApiScope {
  return Object.hasOwn(publicApiGrants, scope);
}

function hashKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

export function issueKey() {
  const key = `zcrm_${randomBytes(32).toString('hex')}`;
  const keyHash = hashKey(key);
  return { key, keyHash, fingerprint: keyHash.slice(0, 16) };
}

export function loadDelegate(orgId: string, id: string) {
  return prisma.user.findFirst({
    where: { orgId, id, isActive: true },
    select: { id: true, orgId: true, role: true },
  });
}

async function authenticate(request: FastifyRequest): Promise<PublicApiAccess | null> {
  const key = request.headers['x-api-key'];
  if (typeof key !== 'string' || !/^zcrm_[0-9a-f]{64}$/.test(key)) return null;

  const keyHash = hashKey(key);
  const identity = await runSystemQuery(() => prisma.publicApiCredential.findUnique({
    where: { keyHash },
    select: { id: true, orgId: true },
  }));
  if (!identity) return null;

  return withTenant(identity.orgId, async () => {
    const credential = await prisma.publicApiCredential.findFirst({
      where: { ...identity, keyHash, revokedAt: null, expiresAt: { gt: new Date() } },
      select: publicApiCredentialSelect,
    });
    if (!credential) return null;

    const delegate = credential.delegatedUserId
      ? await loadDelegate(credential.orgId, credential.delegatedUserId)
      : null;
    if (credential.delegatedUserId && !delegate) return null;
    return { credential, delegate };
  }, { userId: identity.id, role: 'public_api' });
}

export function publicApiAuth(request: FastifyRequest, reply: FastifyReply, done: HookHandlerDoneFunction) {
  void authenticate(request).then((access) => {
    if (!access) {
      reply.status(401).send({ error: 'Invalid API key' });
      return;
    }
    request.publicApiAccess = access;
    enterTenantContext({
      orgId: access.credential.orgId,
      userId: access.credential.id,
      role: 'public_api',
    });
    done();
  }, done);
}

export function principalHasPublicScope(principal: Principal, scope: PublicApiScope) {
  const [resource, action] = publicApiGrants[scope];
  return userHasGrant(principal.id, resource, action);
}

export async function canUsePublicScope(access: PublicApiAccess, scope: PublicApiScope) {
  return access.credential.scopes.includes(scope) &&
    (!access.delegate || await principalHasPublicScope(access.delegate, scope));
}

export function requirePublicScope(scope: PublicApiScope) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(request.publicApiAccess && await canUsePublicScope(request.publicApiAccess, scope))) {
      return reply.status(403).send({ error: 'API key scope required' });
    }
  };
}

export async function publicContactWhere(
  list: Allowlist,
  principal: Principal | null,
  edit = false,
): Promise<Prisma.ContactWhereInput> {
  let ids = list.contactIds;
  if (principal && !edit && ids.length) {
    const { accessibleContactIds } = await getContactScope(principal.id, principal.orgId, principal.role);
    if (accessibleContactIds !== null) {
      const visible = new Set(accessibleContactIds);
      ids = ids.filter((id) => visible.has(id));
    }
  }

  // A public key never gets the Privacy unlock exemption of a human session.
  const unsafeNick = { OR: [{ orgId: { not: list.orgId } }, { privacyMode: { not: 'sub' } }] };
  return {
    orgId: list.orgId,
    ...(principal && edit && contactWriteWhere({ orgId: list.orgId, userId: principal.id, legacyRole: principal.role })),
    id: { in: ids },
    mergedInto: null,
    friends: { none: { zaloAccount: unsafeNick } },
    conversations: { none: { zaloAccount: unsafeNick } },
  };
}

export function publicNickWhere(
  list: Allowlist,
  principal: Principal | null,
  send = false,
): Prisma.ZaloAccountWhereInput {
  return {
    id: { in: list.zaloAccountIds },
    orgId: list.orgId,
    privacyMode: 'sub',
    ...(principal && zaloContentWhere(principal.id, send ? 'chat' : 'read')),
  };
}

export async function publicConversationWhere(
  list: Allowlist,
  principal: Principal | null,
  send = false,
): Promise<Prisma.ConversationWhereInput> {
  const contact = await publicContactWhere(list, principal);
  return {
    orgId: list.orgId,
    id: { in: list.conversationIds },
    deletedAt: null,
    ...(send && { isVirtual: false }),
    zaloAccount: { ...publicNickWhere(list, principal, send), ...(!send && { archivedAt: null }) },
    OR: [{ contactId: null }, { contact }],
  };
}

export async function findPublicAppointments(
  list: Allowlist,
  principal: Principal | null,
  filter: Prisma.AppointmentWhereInput = {},
  limit = 100,
  order: 'asc' | 'desc' = 'asc',
) {
  const contact = await publicContactWhere(list, principal);
  const candidates = await prisma.appointment.findMany({
    where: { AND: [{ orgId: list.orgId, id: { in: list.appointmentIds }, contact }, filter] },
    include: { contact: { select: { id: true, fullName: true, phone: true } } },
    orderBy: [{ appointmentDate: order }, { id: 'asc' }],
  });
  const linkedIds = candidates.map((appointment) => appointment.zaloMessageId).filter((id): id is string => id !== null);
  if (linkedIds.length === 0) {
    return candidates.filter((appointment) => appointment.source === 'manual').slice(0, limit);
  }

  const conversation = await publicConversationWhere(list, principal);
  const visibleMessages = await prisma.message.findMany({
    where: { id: { in: linkedIds }, isDeleted: false, conversation },
    select: { id: true, conversation: { select: { contactId: true } } },
  });
  const contactsByMessage = new Map(visibleMessages.map((message) => [message.id, message.conversation.contactId]));
  return candidates.filter((appointment) => appointment.zaloMessageId
    ? contactsByMessage.get(appointment.zaloMessageId) === appointment.contactId
    : appointment.source === 'manual').slice(0, limit);
}
