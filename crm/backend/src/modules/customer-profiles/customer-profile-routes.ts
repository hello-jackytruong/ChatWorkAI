import { Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { requireAnyGrant, requireGrant } from '../rbac/rbac-middleware.js';
import { patCrmContactPrivacyWhere } from '../contacts/pat-crm-scope.js';
import { CustomerProfileError } from './customer-card-rules.js';
import {
  cardProductInput, cardProductListInput, createProfileInput, profileListInput, updateProfileInput,
} from './customer-profile-input.js';
import {
  createCustomerProfile, customerProfileContactReadWhere, getCustomerProfile, listCustomerProfiles, updateCustomerProfile,
} from './customer-profile-service.js';

const actor = (request: FastifyRequest) => ({ ...request.user!, privacyWhere: patCrmContactPrivacyWhere(request) });
const profilePath = '/api/v1/customer-profiles';
const productPath = '/api/v1/card-products';
const contactAccess = requireGrant('contact', 'access');
const productSelect = { id: true, name: true, activationDays: true, annualFeeWaiverMonths: true, active: true } as const;

function requireMcpConfirmation(request: FastifyRequest, confirm: boolean | undefined) {
  if (request.mcpProvenance && confirm !== true) {
    throw new CustomerProfileError(400, 'CARD_PROFILE_CONFIRMATION_REQUIRED', 'Cần xác nhận trước khi lưu hồ sơ mở thẻ qua MCP');
  }
}

function requireProductName(name: string | undefined): asserts name is string {
  if (!name) throw new CustomerProfileError(400, 'INVALID_CARD_PRODUCT_NAME', 'Cần nhập tên dòng thẻ');
}

export async function customerProfileRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store'); });
  app.addHook('preHandler', authMiddleware);
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof CustomerProfileError) {
      return reply.code(error.statusCode).send({
        error: error.message, code: error.code,
        ...(error.existingProfileId && { existingProfileId: error.existingProfileId }),
      });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' &&
        request.routeOptions.url?.startsWith(productPath)) {
      return reply.code(409).send({ error: 'Tên dòng thẻ đã tồn tại', code: 'CARD_PRODUCT_NAME_CONFLICT' });
    }
    // Neither request values nor database error details belong in profile responses or logs.
    const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode : 500;
    if (status >= 500) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      request.log.error({ method: request.method, route: request.routeOptions.url, code }, 'Customer profile request failed');
    }
    return reply.code(status).send({
      error: status >= 500 ? 'Không thể xử lý hồ sơ mở thẻ' : 'Yêu cầu hồ sơ mở thẻ không hợp lệ',
    });
  });

  app.get(profilePath, { preHandler: contactAccess }, async request => listCustomerProfiles(actor(request), profileListInput(request.query, false)));
  // Search terms can contain personal data. Keep them out of server and reverse-proxy URLs.
  app.post(profilePath + '/search', { preHandler: contactAccess }, async request => listCustomerProfiles(actor(request), profileListInput(request.body, true)));
  app.get<{ Params: { id: string } }>(profilePath + '/:id', { preHandler: contactAccess }, async request => getCustomerProfile(actor(request), request.params.id));
  app.post(profilePath, {
    preHandler: [contactAccess, requireAnyGrant(['contact', 'create'], ['contact', 'edit'])],
  }, async (request, reply) => {
    const input = createProfileInput(request.body);
    requireMcpConfirmation(request, input.confirm);
    return reply.code(201).send(await createCustomerProfile(actor(request), input));
  });
  app.patch<{ Params: { id: string } }>(profilePath + '/:id', {
    preHandler: [contactAccess, requireGrant('contact', 'edit')],
  }, async request => {
    const input = updateProfileInput(request.body);
    requireMcpConfirmation(request, input.confirm);
    return updateCustomerProfile(actor(request), request.params.id, input.data);
  });

  app.get(productPath, async request => {
    const { includeInactive, includeUsedInactive } = cardProductListInput(request.query);
    const { id, orgId } = request.user!;
    const canManage = !request.mcpProvenance && (await userHasGrant(id, 'settings', 'create', { orgId }) ||
      await userHasGrant(id, 'settings', 'edit', { orgId }));
    if ((includeInactive && !canManage) ||
        ((!canManage || (includeUsedInactive && !includeInactive)) && !await userHasGrant(id, 'contact', 'access', { orgId }))) {
      throw new CustomerProfileError(403, 'CARD_PRODUCT_FORBIDDEN', 'Bạn không có quyền xem các dòng thẻ này');
    }
    const where: Prisma.CardProductWhereInput = { orgId };
    if (!includeInactive) {
      if (includeUsedInactive) {
        where.OR = [
          { active: true },
          { profiles: { some: { orgId, contact: await customerProfileContactReadWhere(actor(request)) } } },
        ];
      } else {
        where.active = true;
      }
    }
    const items = await prisma.cardProduct.findMany({
      where, select: productSelect,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return { items };
  });

  app.post(productPath, { preHandler: requireGrant('settings', 'create') }, async (request, reply) => {
    const { id: userId, orgId } = request.user!;
    const data = cardProductInput(request.body);
    const { name } = data;
    requireProductName(name);
    const result = await tenantTransaction(async tx => {
      const created = await tx.cardProduct.create({ data: { ...data, orgId, name }, select: productSelect });
      await tx.activityLog.create({
        data: {
          orgId, userId, entityType: 'card_product', entityId: created.id, category: 'system', action: 'card_product_created',
          details: { changedFields: Object.keys(data), old: null, new: created.active },
        },
      });
      return created;
    });
    return reply.code(201).send(result);
  });

  app.patch<{ Params: { id: string } }>(productPath + '/:id', { preHandler: requireGrant('settings', 'edit') }, async request => {
    const { id: userId, orgId } = request.user!;
    const { id } = request.params;
    const data = cardProductInput(request.body);
    return tenantTransaction(async tx => {
      await tx.$queryRaw`SELECT id FROM card_products WHERE id = ${id} AND org_id = ${orgId} FOR NO KEY UPDATE`;
      const current = await tx.cardProduct.findFirst({ where: { id, orgId }, select: productSelect });
      if (!current) throw new CustomerProfileError(404, 'CARD_PRODUCT_NOT_FOUND', 'Không tìm thấy dòng thẻ');
      const changedFields = (Object.keys(data) as (keyof typeof data)[]).filter(field => data[field] !== current[field]);
      if (!changedFields.length) return current;
      const updated = await tx.cardProduct.update({ where: { id, orgId }, data, select: productSelect });
      await tx.activityLog.create({
        data: {
          orgId, userId, entityType: 'card_product', entityId: id, category: 'system', action: 'card_product_updated',
          details: { changedFields, ...(current.active === updated.active ? {} : { old: current.active, new: updated.active }) },
        },
      });
      return updated;
    });
  });
}
