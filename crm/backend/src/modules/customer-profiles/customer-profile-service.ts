import { Prisma } from '@prisma/client';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { normalizePhone, phoneVariants } from '../../shared/utils/phone.js';
import { contactWriteWhere, getContactScope } from '../contacts/contact-scope.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { lockProfileContacts } from './contact-profile-lifecycle.js';
import { CustomerProfileError, formatBusinessDate, validateIssueDate, vietnamToday } from './customer-card-rules.js';
import { PHONE_CHARACTERS, type createProfileInput, type ProfileData, type profileListInput, type contactInfoInput } from './customer-profile-input.js';

const profileSelect = {
  id: true, updatedAt: true, contactId: true, cardProductId: true, issuedOn: true,
  cardStatusOverride: true, note: true, spendDueOn: true, cancelDueOn: true,
  contact: { select: { id: true, fullName: true, phone: true } },
  cardProduct: { select: { name: true } },
} satisfies Prisma.CustomerCardProfileSelect;

type Profile = Prisma.CustomerCardProfileGetPayload<{ select: typeof profileSelect }>;
type CreateInput = ReturnType<typeof createProfileInput>;
type ListInput = ReturnType<typeof profileListInput>;
export type ProfileActor = { id: string; orgId: string; role: string; privacyWhere?: Prisma.ContactWhereInput };

export class ProfilePhoneInUse extends CustomerProfileError {
  constructor(readonly existing: { name: string | null; profiles: number; nameMismatch: boolean }) {
    super(409, 'CARD_PROFILE_PHONE_IN_USE', 'Số điện thoại đã có trong CRM');
  }
}

export function privateNickContactFilter(orgId: string): Prisma.ContactWhereInput {
  const zaloAccount = { orgId, privacyMode: 'main' as const };
  return { friends: { none: { orgId, zaloAccount } }, conversations: { none: { orgId, zaloAccount } } };
}

function cardStatus(profile: Profile) {
  return profile.cardStatusOverride ?? (profile.issuedOn ? 'ISSUED' : null);
}

function lifecycleWhere(status: ListInput['cardStatus']): Prisma.CustomerCardProfileWhereInput {
  if (!status) return {};
  if (status === 'ISSUED' || status === 'UNISSUED') {
    return { cardStatusOverride: null, issuedOn: status === 'ISSUED' ? { not: null } : null };
  }
  return { cardStatusOverride: status };
}

function profileDto(profile: Profile) {
  return {
    id: profile.id,
    updatedAt: profile.updatedAt.toISOString(),
    contact: profile.contact,
    cardProductId: profile.cardProductId,
    cardProductName: profile.cardProduct?.name ?? null,
    issuedOn: formatBusinessDate(profile.issuedOn),
    cardStatus: cardStatus(profile),
    note: profile.note,
    spendDueOn: formatBusinessDate(profile.spendDueOn),
    cancelDueOn: formatBusinessDate(profile.cancelDueOn),
  };
}

export async function customerProfileContactReadWhere(user: ProfileActor): Promise<Prisma.ContactWhereInput> {
  const scope = await getContactScope(user.id, user.orgId, user.role);
  return {
    orgId: user.orgId, mergedInto: null,
    ...(scope.accessibleContactIds === null ? {} : { id: { in: scope.accessibleContactIds } }),
    AND: user.privacyWhere,
  };
}

async function canEditContact(tx: TxClient, user: ProfileActor, contactId: string, visibility: Prisma.ContactWhereInput) {
  const { id: userId, orgId, role: legacyRole } = user;
  if (!await userHasGrant(userId, 'contact', 'edit', { orgId, tx })) return false;
  return !!await tx.contact.findFirst({
    where: { ...contactWriteWhere({ userId, orgId, legacyRole, contactId }), AND: visibility },
    select: { id: true },
  });
}

const accentedLetters = 'àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ';
const plainLetters = accentedLetters.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
const vietnameseLetters = accentedLetters + accentedLetters.toUpperCase();
const foldedLetters = plainLetters + plainLetters;

const vietnamOffset = 7 * 3_600_000;
const dayMs = 24 * 3_600_000;

function profileDateField(field: ListInput['dateField']) {
  return field === 'createdOn' ? 'createdAt' : field;
}

function dateBounds(field: ListInput['dateField'], from?: Date, to?: Date): Prisma.CustomerCardProfileWhereInput {
  if (field === 'createdOn') {
    // Creation timestamps use the UTC boundaries of the local Vietnam day.
    return { createdAt: {
      gte: from && new Date(from.getTime() - vietnamOffset),
      lt: to && new Date(to.getTime() + dayMs - vietnamOffset),
    } };
  }
  return field ? { [field]: { gte: from, lte: to, not: null } } : {};
}

async function customerProfileScope(user: ProfileActor, query: ListInput, chatbotSearch: boolean) {
  const contactVisibility = await customerProfileContactReadWhere(user);
  const contact = { ...contactVisibility };
  if (query.q) {
    // Prisma's PostgreSQL contains filter treats percent/underscore as LIKE wildcards.
    const name = query.q.replace(/[\\%_]/g, '\\$&');
    const phone = PHONE_CHARACTERS.test(query.q) ? normalizePhone(query.q) : null;
    const folded = query.q.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
    const phoneSuffix = chatbotSearch && /^\d{4}$/.test(query.q) ? query.q : undefined;
    const accentMatches = chatbotSearch && !phone && !phoneSuffix && folded.length >= 2
      ? await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM contacts WHERE org_id = ${user.orgId} AND merged_into IS NULL AND (
          strpos(lower(translate(normalize(coalesce(full_name, '')), ${vietnameseLetters}, ${foldedLetters})), ${folded}) > 0 OR
          strpos(lower(translate(normalize(coalesce(crm_name, '')), ${vietnameseLetters}, ${foldedLetters})), ${folded}) > 0
        )`
      : [];
    contact.OR = phoneSuffix ? [{ phoneNormalized: { endsWith: phoneSuffix } }] : [
      { fullName: { contains: name, mode: 'insensitive' } },
      { crmName: { contains: name, mode: 'insensitive' } },
      ...(phone ? [{ phoneNormalized: phone }] : []),
      ...(accentMatches.length ? [{ id: { in: accentMatches.map(row => row.id) } }] : []),
    ];
  }
  const lifecycle: Prisma.CustomerCardProfileWhereInput = {
    ...(query.outstanding === 'SPEND' && { spendDueOn: { not: null }, cardStatusOverride: null }),
    ...(query.outstanding === 'CANCEL' && { cancelDueOn: { not: null }, OR: [{ cardStatusOverride: null }, { cardStatusOverride: 'SPENT' }] }),
  };
  const scope: Prisma.CustomerCardProfileWhereInput = {
    orgId: user.orgId, contact, contactId: query.contactId, cardProductId: query.cardProductId,
    AND: [lifecycle, dateBounds(query.dateField, query.from, query.to)],
  };
  return { scope, contactVisibility };
}

export async function listCustomerProfiles(user: ProfileActor, query: ListInput, chatbotSearch = false) {
  const { scope, contactVisibility } = await customerProfileScope(user, query, chatbotSearch);
  const dateField = profileDateField(query.dateField);
  const where: Prisma.CustomerCardProfileWhereInput = {
    ...scope, ...lifecycleWhere(query.cardStatus),
  };
  return tenantTransaction(async tx => {
    const items = await tx.customerCardProfile.findMany({
      where, select: profileSelect, orderBy: [dateField ? { [dateField]: 'asc' } : { createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit, skip: (query.page - 1) * query.limit,
    });
    const cardCounts = { UNISSUED: 0, ISSUED: 0, SPENT: 0, CANCELLED: 0 };
    for (const status of ['UNISSUED', 'ISSUED', 'SPENT', 'CANCELLED'] as const) {
      cardCounts[status] = await tx.customerCardProfile.count({ where: { ...scope, ...lifecycleWhere(status) } });
    }
    const total = query.cardStatus ? cardCounts[query.cardStatus] : Object.values(cardCounts).reduce((sum, count) => sum + count, 0);
    return {
      items: items.map(profileDto), total, cardCounts,
      ...(query.contactId && { canEditContact: await canEditContact(tx, user, query.contactId, contactVisibility) }),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function dailyCustomerProfiles(user: ProfileActor, query: ListInput) {
  const dateField = query.dateField ?? 'createdOn';
  const field = profileDateField(dateField)!;
  const { scope } = await customerProfileScope(user, { ...query, dateField }, true);
  const where = { ...scope, ...lifecycleWhere(query.cardStatus) };
  return tenantTransaction(async tx => {
    const days: Array<{ date: string; count: number }> = [];
    let before: Date | undefined;
    // Seek to the latest remaining day with data, skipping empty calendar days.
    for (let index = 0; index <= query.limit; index++) {
      const latest = await tx.customerCardProfile.findFirst({
        where: { AND: [where, { [field]: { lt: before } }] },
        select: { [field]: true },
        orderBy: { [field]: 'desc' },
      });
      const timestamp = latest?.[field];
      if (!timestamp) break;
      const day = field === 'createdAt' ? vietnamToday(timestamp) : timestamp;
      const date = formatBusinessDate(day)!;
      if (index === query.limit) return { days, earlierThrough: date };
      const count = await tx.customerCardProfile.count({ where: { AND: [where, dateBounds(dateField, day, day)] } });
      days.push({ date, count });
      before = field === 'createdAt' ? new Date(day.getTime() - vietnamOffset) : day;
    }
    return { days, earlierThrough: null };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

function notFound() {
  return new CustomerProfileError(404, 'CARD_PROFILE_NOT_FOUND', 'Không tìm thấy hồ sơ mở thẻ');
}

function conflict() {
  return new CustomerProfileError(409, 'CARD_PROFILE_CONTACT_CONFLICT',
    'Không thể gắn hồ sơ với SĐT này. Hãy kiểm tra số điện thoại hoặc quyền với khách hàng.');
}

function contactForbidden() {
  return new CustomerProfileError(403, 'CARD_PROFILE_CONTACT_FORBIDDEN', 'Bạn không có quyền thao tác với khách hàng này');
}

export async function getCustomerProfile(user: ProfileActor, id: string) {
  const visibility = await customerProfileContactReadWhere(user);
  return tenantTransaction(async tx => {
    const profile = await tx.customerCardProfile.findFirst({
      where: { id, orgId: user.orgId, contact: visibility }, select: profileSelect,
    });
    if (!profile) throw notFound();
    return { ...profileDto(profile), canEdit: await canEditContact(tx, user, profile.contact.id, visibility) };
  });
}

async function validateProduct(tx: TxClient, orgId: string, cardProductId: string | null | undefined) {
  if (!cardProductId) return;
  const [product] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_products WHERE id = ${cardProductId} AND org_id = ${orgId} AND active FOR SHARE
  `;
  if (!product) throw new CustomerProfileError(400, 'CARD_PRODUCT_UNAVAILABLE', 'Dòng thẻ không tồn tại hoặc đã ngừng dùng');
}

function profileData(data: ProfileData) {
  const { cardStatus, ...rest } = data;
  return { ...rest, ...(cardStatus !== undefined && { cardStatusOverride: cardStatus === 'ISSUED' ? null : cardStatus }) };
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

type CreateProfileOptions = { preventPhoneReuse?: boolean; matchExistingName?: boolean };

async function attachContact(tx: TxClient, user: ProfileActor, input: CreateInput, phoneNormalized: string, options: CreateProfileOptions) {
  const { id: userId, orgId, role: legacyRole } = user;
  // Profile creates for the same number share one contact even when submitted concurrently.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${orgId + ':card-contact:' + phoneNormalized}, 0))::text`;
  const selected = await selectContact(tx, orgId, input, phoneNormalized);
  if (selected) {
    await lockProfileContacts(tx, orgId, [selected.id]);
    const matched = await tx.contact.findFirst({
      where: {
        ...contactWriteWhere({ userId, orgId, legacyRole, contactId: selected.id }),
        mergedInto: null, AND: user.privacyWhere,
      },
      select: { id: true, fullName: true, phone: true, phoneNormalized: true },
    });
    if (!matched || !matched.phone || normalizePhone(matched.phone) !== phoneNormalized) throw conflict();
    if (!await userHasGrant(userId, 'contact', 'edit', { orgId, tx })) throw contactForbidden();
    const nameMismatch = !!matched.fullName?.trim() &&
      matched.fullName.trim().normalize().toLowerCase() !== input.fullName.trim().normalize().toLowerCase();
    if (options.preventPhoneReuse || options.matchExistingName && nameMismatch) {
      const profiles = await tx.customerCardProfile.count({ where: { orgId, contactId: matched.id } });
      throw new ProfilePhoneInUse({ name: matched.fullName, profiles, nameMismatch });
    }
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
    data: { orgId, assignedUserId: userId, fullName: input.fullName, phone: input.phone }, select: { id: true },
  });
  await tx.contactAccess.create({ data: { orgId, userId, contactId: created.id, role: 'primary', source: 'manual' } });
  return created.id;
}

export async function createCustomerProfile(user: ProfileActor, input: CreateInput, transaction?: TxClient, options: CreateProfileOptions = {}) {
  const { id: userId, orgId } = user;
  const phoneNormalized = normalizePhone(input.phone)!;
  async function create(tx: TxClient) {
    const contactId = await attachContact(tx, user, input, phoneNormalized, options);
    const data = profileData(input.data);
    validateIssueDate(data.issuedOn);
    await validateProduct(tx, orgId, data.cardProductId);
    const created = await tx.customerCardProfile.create({
      data: { orgId, contactId, ...data }, select: profileSelect,
    });
    await tx.activityLog.create({
      data: {
        orgId, userId, entityType: 'contact', entityId: contactId, category: 'customer_info', action: 'customer_card_profile_created',
        details: { profileId: created.id, changedFields: Object.keys(data), old: null, new: cardStatus(created) },
      },
    });
    return { ...profileDto(created), canEdit: await userHasGrant(userId, 'contact', 'edit', { orgId, tx }) };
  }
  if (transaction) return create(transaction);
  try {
    return await tenantTransaction(create);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    throw conflict();
  }
}

function equalField(left: unknown, right: unknown): boolean {
  return left instanceof Date && right instanceof Date ? left.getTime() === right.getTime() : left === right;
}

export async function updateCustomerProfile(user: ProfileActor, id: string, input: ProfileData, options: {
  tx?: TxClient;
  contact?: ReturnType<typeof contactInfoInput>;
  noteAppend?: string;
} = {}) {
  const { id: userId, orgId } = user;
  const visibility = await customerProfileContactReadWhere(user);
  const update = async (tx: TxClient) => {
    const where = { id, orgId, contact: visibility };
    const visible = await tx.customerCardProfile.findFirst({ where, select: { contactId: true } });
    if (!visible) throw notFound();
    if (options.contact) await lockProfileContacts(tx, orgId, [visible.contactId]);
    await tx.$queryRaw`SELECT id FROM customer_card_profiles WHERE id = ${id} AND org_id = ${orgId} FOR NO KEY UPDATE`;
    const current = await tx.customerCardProfile.findFirst({ where, select: profileSelect });
    if (!current) throw notFound();
    if (!await canEditContact(tx, user, current.contactId, visibility)) throw contactForbidden();

    const note = options.noteAppend === undefined ? input.note :
      [input.note === undefined ? current.note : input.note, options.noteAppend].filter(Boolean).join('\n');
    if (note && note.length > 4000) {
      throw new CustomerProfileError(400, 'CARD_PROFILE_NOTE_TOO_LONG', 'Ghi chú vượt quá 4000 ký tự.');
    }
    const data = profileData({ ...input, ...(note !== undefined && { note }) });
    const changedFields = (Object.keys(data) as (keyof typeof data)[])
      .filter(field => !equalField(data[field], current[field]));
    validateIssueDate(data.issuedOn);
    if (data.cardProductId !== current.cardProductId) await validateProduct(tx, orgId, data.cardProductId);

    const identity = options.contact;
    const contactFields = identity ? (Object.keys(identity) as (keyof typeof identity)[])
      .filter(field => identity[field] !== current.contact[field]) : [];
    if (!changedFields.length && !contactFields.length) return { ...profileDto(current), canEdit: true };
    if (contactFields.length) {
      await tx.contact.update({
        where: { id: current.contactId, orgId },
        data: { ...identity, ...(identity?.phone && { phoneNormalized: normalizePhone(identity.phone) }) },
      });
    }
    const result = changedFields.length
      ? await tx.customerCardProfile.update({ where: { id, orgId }, data, select: profileSelect })
      : await tx.customerCardProfile.findFirstOrThrow({ where, select: profileSelect });
    await tx.activityLog.create({
      data: {
        orgId, userId, entityType: 'contact', entityId: current.contactId, category: 'customer_info', action: 'customer_card_profile_updated',
        details: { profileId: result.id, changedFields: [...contactFields, ...changedFields],
          ...(cardStatus(current) === cardStatus(result) ? {} : { old: cardStatus(current), new: cardStatus(result) }) },
      },
    });
    return { ...profileDto(result), canEdit: true };
  };
  return options.tx ? update(options.tx) : tenantTransaction(update);
}
