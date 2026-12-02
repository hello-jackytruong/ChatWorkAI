import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { getOwnerScope, applyOwnerScope } from '../rbac/owner-scope.js';
import { requireGrant } from '../rbac/rbac-middleware.js';

const access = requireGrant('customer_list', 'access');
const create = requireGrant('customer_list', 'create');
const edit = requireGrant('customer_list', 'edit');
const remove = requireGrant('customer_list', 'delete');

export async function requireCustomerListAccess(request: FastifyRequest, reply: FastifyReply) {
  const { user, method } = request;
  if (!user) return reply.code(401).send({ code: 'UNAUTHORIZED' });
  const { id, entryId } = (request.params ?? {}) as { id?: string; entryId?: string };
  const path = request.routeOptions.url ?? '';
  const grant = method === 'GET' || path.endsWith('/dry-run') ? access
    : method === 'DELETE' || path.endsWith('/bulk') && (request.body as { action?: string })?.action === 'delete' ? remove
    : method === 'POST' && !id ? create : edit;
  await grant(request, reply);
  if (reply.sent || (!id && !entryId)) return;
  if (path.endsWith('/entries/bulk') && (request.body as { action?: string })?.action === 'overwrite') {
    await requireGrant('contact', 'edit')(request, reply);
    if (reply.sent) return;
  }
  const scope = await getOwnerScope({ userId: user.id, orgId: user.orgId, legacyRole: user.role,
    // A list-wide read grant does not grant mutation of other owners' lists.
    ...(method === 'GET' ? { resource: 'customer_list' as const } : {}) });
  const where = { orgId: user.orgId, ...applyOwnerScope(scope) };
  if (id) {
    if (await prisma.customerList.findFirst({ where: { id, ...where }, select: { id: true } })) return;
  } else if (await prisma.customerListEntry.findFirst({ where: { id: entryId, customerList: where }, select: { id: true } })) return;
  return reply.code(404).send({ error: 'list_not_found', code: 'CUSTOMER_LIST_NOT_FOUND' });
}
