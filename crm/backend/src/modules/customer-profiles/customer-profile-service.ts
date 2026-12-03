import { Prisma } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { normalizePhone, phoneVariants } from '../../shared/utils/phone.js';
import { contactWriteWhere, getContactScope } from '../contacts/contact-scope.js';
import { patCrmContactPrivacyWhere } from '../contacts/pat-crm-scope.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { lockProfileContacts } from './contact-profile-lifecycle.js';
import {
  activationSummary, addCalendarMonths, CustomerProfileError, DEFAULT_ACTIVATION_DAYS,
  formatBusinessDate, validateProfileDates, vietnamToday, type ActivationStatus,
} from './customer-card-rules.js';
import { PHONE_CHARACTERS, type createProfileInput, type ProfileData, type profileListInput } from './customer-profile-input.js';

const profileRelations = {
  contact: { select: { id: true, fullName: true, phone: true, email: true } },
  cardProduct: { select: { name: true } },
} satisfies Prisma.CustomerCardProfileInclude;

type Profile = Prisma.CustomerCardProfileGetPayload<{ include: typeof profileRelations }>;
type CreateInput = ReturnType<typeof createProfileInput>;
type ListInput = ReturnType<typeof profileListInput>;

function profileDto(profile: Profile, today = vietnamToday()) {
  return {
    id: profile.id,
    contact: profile.contact,
    company: profile.company,
    cccdLast6: profile.cccdLast6,
    cardProductId: profile.cardProductId,
    cardProductName: profile.cardProduct?.name ?? null,
    creditLimit: profile.creditLimit === null ? null : Number(profile.creditLimit),
    submittedOn: formatBusinessDate(profile.submittedOn),
    approvedOn: formatBusinessDate(profile.approvedOn),
    issuedOn: formatBusinessDate(profile.issuedOn),
    activatedOn: formatBusinessDate(profile.activatedOn),
    status: profile.status,
    activationDays: profile.activationDays,
    annualFeeWaiverMonths: profile.annualFeeWaiverMonths,
    activationDueOn: formatBusinessDate(profile.activationDueOn),
    ...activationSummary(profile.activationDueOn, profile.activatedOn, today),
    annualFeeWaiverEndsOn: formatBusinessDate(addCalendarMonths(profile.approvedOn, profile.annualFeeWaiverMonths)),
  };
}

export async function customerProfileContactReadWhere(request: FastifyRequest): Promise<Prisma.ContactWhereInput> {
  const user = request.user!;
  const scope = await getContactScope(user.id, user.orgId, user.role);
  return {
    orgId: user.orgId, mergedInto: null,
    ...(scope.accessibleContactIds === null ? {} : { id: { in: scope.accessibleContactIds } }),
    AND: patCrmContactPrivacyWhere(request),
  };
}

async function canEditContact(tx: TxClient, request: FastifyRequest, contactId: string, visibility: Prisma.ContactWhereInput) {
  const { id: userId, orgId, role: legacyRole } = request.user!;
  if (!await userHasGrant(userId, 'contact', 'edit', { orgId, tx })) return false;
  return !!await tx.contact.findFirst({
    where: { ...contactWriteWhere({ userId, orgId, legacyRole, contactId }), AND: visibility },
    select: { id: true },
  });
}

function activationWhere(status: ActivationStatus | undefined, today: Date): Prisma.CustomerCardProfileWhereInput {
  switch (status) {
    case 'ACTIVATED': return { activatedOn: { not: null } };
    case 'NO_DEADLINE': return { activatedOn: null, activationDueOn: null };
    case 'PENDING': return { activatedOn: null, activationDueOn: { gte: today } };
    case 'OVERDUE': return { activatedOn: null, activationDueOn: { lt: today } };
    default: return {};
  }
}

export async function listCustomerProfiles(request: FastifyRequest, query: ListInput) {
  const today = vietnamToday();
  const contactVisibility = await customerProfileContactReadWhere(request);
  const contact = { ...contactVisibility };
  if (query.q) {
    // Prisma's PostgreSQL contains filter treats percent/underscore as LIKE wildcards.
    const name = query.q.replace(/[\\%_]/g, '\\$&');
    const phone = PHONE_CHARACTERS.test(query.q) ? normalizePhone(query.q) : null;
    contact.OR = [
      { fullName: { contains: name, mode: 'insensitive' } },
      { crmName: { contains: name, mode: 'insensitive' } },
      ...(phone ? [{ phoneNormalized: phone }] : []),
    ];
  }
  const base = {
    orgId: request.user!.orgId, contact, contactId: query.contactId,
    cccdLast6: query.cccdLast6, cardProductId: query.cardProductId,
    ...activationWhere(query.activationStatus, today),
  };
  const where = { ...base, status: query.status };
  return tenantTransaction(async tx => {
    const grouped = await tx.customerCardProfile.groupBy({ by: ['status'], where: base, _count: { _all: true } });
    const counts = { SUBMITTED: 0, NEEDS_INFO: 0, APPROVED: 0, REJECTED: 0 };
    for (const group of grouped) counts[group.status] = group._count._all;
    const items = await tx.customerCardProfile.findMany({
      where, include: profileRelations, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit, skip: (query.page - 1) * query.limit,
    });
    const total = query.status ? counts[query.status] : Object.values(counts).reduce((sum, value) => sum + value, 0);
    return {
      items: items.map(item => profileDto(item, today)), total, counts,
      ...(query.contactId && { canEditContact: await canEditContact(tx, request, query.contactId, contactVisibility) }),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

function notFound() {
  return new CustomerProfileError(404, 'CARD_PROFILE_NOT_FOUND', 'Không tìm thấy hồ sơ mở thẻ');
}

function conflict(existingProfileId?: string) {
  return new CustomerProfileError(409, 'CARD_PROFILE_CONTACT_CONFLICT',
    'Không thể gắn hồ sơ với SĐT này. Hãy kiểm tra SĐT hoặc mở hồ sơ hiện có.', existingProfileId);
}

function contactForbidden() {
  return new CustomerProfileError(403, 'CARD_PROFILE_CONTACT_FORBIDDEN', 'Bạn không có quyền thao tác với khách hàng này');
}

export async function getCustomerProfile(request: FastifyRequest, id: string) {
  const visibility = await customerProfileContactReadWhere(request);
  return tenantTransaction(async tx => {
    const profile = await tx.customerCardProfile.findFirst({
      where: { id, orgId: request.user!.orgId, contact: visibility }, include: profileRelations,
    });
    if (!profile) throw notFound();
    return { ...profileDto(profile), canEdit: await canEditContact(tx, request, profile.contact.id, visibility) };
  });
}

async function policySnapshot(tx: TxClient, orgId: string, cardProductId: string | null) {
  if (cardProductId === null) return { activationDays: DEFAULT_ACTIVATION_DAYS, annualFeeWaiverMonths: null };
  const [product] = await tx.$queryRaw<{ activationDays: number; annualFeeWaiverMonths: number }[]>`
    SELECT activation_days AS "activationDays", annual_fee_waiver_months AS "annualFeeWaiverMonths"
    FROM card_products WHERE id = ${cardProductId} AND org_id = ${orgId} AND active
    FOR SHARE
  `;
  if (!product) {
    throw new CustomerProfileError(400, 'CARD_PRODUCT_UNAVAILABLE', 'Dòng thẻ không tồn tại hoặc đã ngừng dùng');
  }
  return product;
}

function profileData(data: ProfileData) {
  const { creditLimit, ...rest } = data;
  return creditLimit === undefined ? rest : { ...rest, creditLimit: creditLimit === null ? null : BigInt(creditLimit) };
}

async function selectContact(tx: TxClient, orgId: string, input: CreateInput, phoneNormalized: string) {
  const select = { id: true } as const;
  if (input.contactId) {
    return tx.contact.findFirst({
      where: { id: input.contactId, orgId, mergedInto: null }, select,
    });
  }
  const canonical = await tx.contact.findFirst({ where: { orgId, mergedInto: null, phoneNormalized }, select });
  if (canonical) return canonical;

  // Older representatives may have a raw phone but predate canonical writes.
  const variants = new Set(phoneVariants(input.phone).map(value => value.replace(/[^0-9]/g, '')));
  if (phoneNormalized.startsWith('84') && phoneNormalized.length === 11) variants.add(phoneNormalized.slice(2));
  const candidates = await tx.$queryRaw<{ id: string; phone: string }[]>(Prisma.sql`
    SELECT id, phone FROM contacts
    WHERE org_id = ${orgId} AND merged_into IS NULL AND phone_normalized IS NULL AND phone IS NOT NULL
      AND regexp_replace(phone, '[^0-9]', '', 'g') IN (${Prisma.join([...variants])})
    ORDER BY id
  `);
  const matches = candidates.filter(({ phone }) => normalizePhone(phone) === phoneNormalized);
  if (matches.length > 1) throw conflict();
  return matches[0];
}

async function attachContact(tx: TxClient, request: FastifyRequest, input: CreateInput, phoneNormalized: string, visibility: Prisma.ContactWhereInput) {
  const { id: userId, orgId, role: legacyRole } = request.user!;
  const selected = await selectContact(tx, orgId, input, phoneNormalized);
  if (selected) {
    await lockProfileContacts(tx, orgId, [selected.id]);
    const matched = await tx.contact.findFirst({
      where: {
        ...contactWriteWhere({ userId, orgId, legacyRole, contactId: selected.id }),
        mergedInto: null, AND: patCrmContactPrivacyWhere(request),
      },
      select: { id: true, fullName: true, phone: true, phoneNormalized: true },
    });
    if (!matched || !matched.phone || normalizePhone(matched.phone) !== phoneNormalized) throw conflict();
    const existing = await tx.customerCardProfile.findFirst({
      where: { orgId, contactId: matched.id, contact: visibility }, select: { id: true },
    });
    if (existing) throw conflict(existing.id);
    if (!await userHasGrant(userId, 'contact', 'edit', { orgId, tx })) throw contactForbidden();
    const missingName = !matched.fullName?.trim();
    const needsCanonicalPhone = matched.phoneNormalized !== phoneNormalized;
    if (missingName || needsCanonicalPhone) {
      await tx.contact.update({
        where: { id: matched.id, orgId },
        data: { ...(missingName && { fullName: input.fullName }), ...(needsCanonicalPhone && { phoneNormalized }) },
      });
    }
    return matched.id;
  }
  if (input.contactId) throw conflict();
  if (!await userHasGrant(userId, 'contact', 'create', { orgId, tx })) throw contactForbidden();
  const created = await tx.contact.create({
    data: { orgId, assignedUserId: userId, fullName: input.fullName, phone: input.phone, email: input.email }, select: { id: true },
  });
  await tx.contactAccess.create({ data: { orgId, userId, contactId: created.id, role: 'primary', source: 'manual' } });
  return created.id;
}

export async function createCustomerProfile(request: FastifyRequest, input: CreateInput) {
  const { id: userId, orgId } = request.user!;
  const phoneNormalized = normalizePhone(input.phone)!;
  const visibility = await customerProfileContactReadWhere(request);
  try {
    return await tenantTransaction(async tx => {
      const contactId = await attachContact(tx, request, input, phoneNormalized, visibility);
      const data = profileData(input.data);
      const snapshot = await policySnapshot(tx, orgId, data.cardProductId ?? null);
      validateProfileDates({
        ...snapshot, status: data.status ?? 'SUBMITTED',
        submittedOn: data.submittedOn ?? null, approvedOn: data.approvedOn ?? null,
        issuedOn: data.issuedOn ?? null, activatedOn: data.activatedOn ?? null,
      });
      const created = await tx.customerCardProfile.create({
        data: { orgId, contactId, ...data, ...snapshot }, include: profileRelations,
      });
      await tx.activityLog.create({
        data: {
          orgId, userId, entityType: 'contact', entityId: contactId, category: 'customer_info', action: 'customer_card_profile_created',
          details: { profileId: created.id, changedFields: [...new Set([...Object.keys(data), 'status'])], old: null, new: created.status },
        },
      });
      return { ...profileDto(created), canEdit: await userHasGrant(userId, 'contact', 'edit', { orgId, tx }) };
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    // The winner has committed before a conflicting unique write is rejected.
    const contact = await customerProfileContactReadWhere(request);
    const existing = await prisma.customerCardProfile.findFirst({
      where: { orgId, contact: { ...contact, phoneNormalized }, contactId: input.contactId }, select: { id: true },
    });
    throw conflict(existing?.id);
  }
}

function equalField(left: unknown, right: unknown): boolean {
  return left instanceof Date && right instanceof Date ? left.getTime() === right.getTime() : left === right;
}

export async function updateCustomerProfile(request: FastifyRequest, id: string, input: ProfileData) {
  const { id: userId, orgId } = request.user!;
  const visibility = await customerProfileContactReadWhere(request);
  return tenantTransaction(async tx => {
    const where = { id, orgId, contact: visibility };
    const visible = await tx.customerCardProfile.findFirst({ where, select: { id: true } });
    if (!visible) throw notFound();
    await tx.$queryRaw`SELECT id FROM customer_card_profiles WHERE id = ${id} AND org_id = ${orgId} FOR NO KEY UPDATE`;
    const current = await tx.customerCardProfile.findFirst({ where, include: profileRelations });
    if (!current) throw notFound();

    if (!await canEditContact(tx, request, current.contact.id, visibility)) throw contactForbidden();
    const data = profileData(input);
    const snapshot = data.cardProductId === undefined || data.cardProductId === current.cardProductId
      ? {} : await policySnapshot(tx, orgId, data.cardProductId);
    const updates = { ...data, ...snapshot };
    const changedFields = (Object.keys(updates) as (keyof typeof updates)[])
      .filter(field => !equalField(updates[field], current[field]));
    if (!changedFields.length) return { ...profileDto(current), canEdit: true };

    validateProfileDates({ ...current, ...updates });
    const result = await tx.customerCardProfile.update({ where: { id, orgId }, data: updates, include: profileRelations });
    await tx.activityLog.create({
      data: {
        orgId, userId, entityType: 'contact', entityId: current.contact.id, category: 'customer_info', action: 'customer_card_profile_updated',
        details: {
          profileId: result.id, changedFields,
          ...(current.status === result.status ? {} : { old: current.status, new: result.status }),
        },
      },
    });
    return { ...profileDto(result), canEdit: true };
  });
}
