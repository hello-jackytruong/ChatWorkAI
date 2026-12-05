import { createHmac, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { config } from '../../../config/index.js';
import { decrypt, encrypt } from '../../../shared/crypto/aes-gcm.js';
import { prisma, tenantTransaction, type TxClient } from '../../../shared/database/prisma-client.js';
import { normalizePhone } from '../../../shared/utils/phone.js';
import { lockProfileContacts } from '../../customer-profiles/contact-profile-lifecycle.js';
import type { ModelTool } from '../../ai/providers/openai-compat.js';
import { CARD_DATE_FIELDS, CARD_STATUSES, CustomerProfileError, formatBusinessDate } from '../../customer-profiles/customer-card-rules.js';
import { createProfileInput, profileListInput, updateProfileInput } from '../../customer-profiles/customer-profile-input.js';
import {
  createCustomerProfile, dailyCustomerProfiles, getCustomerProfile, listCustomerProfiles, privateNickContactFilter, ProfilePhoneInUse, updateCustomerProfile,
} from '../../customer-profiles/customer-profile-service.js';
import { userHasGrant } from '../../rbac/permission-group-service.js';
import { redactCardIdentifiers, redactProfileToolArguments } from '../profile-identifiers.js';
import { loadBot, readThread, sendsOn } from '../store.js';
import { step, type RunInput } from './store.js';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const nullableString = { type: ['string', 'null'] };
const enumeration = (...values: string[]) => ({ type: 'string', enum: values });
const writeFields = {
  cardProductId: nullableString, issuedOn: nullableString, note: nullableString,
  cardStatus: { type: ['string', 'null'], enum: [...CARD_STATUSES, null] },
};
const filters = {
  q: string, cardProductId: string, cardStatus: enumeration(...CARD_STATUSES, 'UNISSUED'),
  dateField: enumeration(...CARD_DATE_FIELDS), from: string, to: string, outstanding: enumeration('SPEND', 'CANCEL'),
};
const selector = { q: string, cardProductId: string, issuedOn: string };
const contact = { fullName: string, phone: string };
const searchViews = ['cancelStatus', 'spendStatus', 'cancelDue', 'spendDue'] as const;
type SearchView = typeof searchViews[number];

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ModelTool {
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

const tools = [
  tool('profile_count', 'Count matching profiles. breakdown includes counts by status. Date bounds use inclusive YYYY-MM-DD.', {
    ...filters, breakdown: { type: 'boolean' },
  }),
  tool('profile_daily', 'Count profiles grouped by calendar day for a chosen date field. Defaults to creation date.', filters),
  tool('profile_search', 'Find profiles. q accepts a name, full phone or four trailing digits. focused uses the last unique card. nextPage continues the saved search. all uses the channel page limit. detail requests private contact details when permitted.', {
    ...filters, page: { type: 'integer' }, limit: { type: 'integer' }, nextPage: { type: 'boolean' },
    all: { type: 'boolean' }, detail: { type: 'boolean' }, focused: { type: 'boolean' }, view: enumeration(...searchViews),
  }),
  tool('profile_products', 'List active card products. Use a returned id when setting or filtering by a product.', {}),
  tool('profile_create', 'Create a card with name and phone. Issue date and product are optional. reuseExisting is only for a new card explicitly requested after a duplicate phone warning.', {
    ...writeFields, ...contact, reuseExisting: boolean,
  }, ['fullName', 'phone']),
  tool('profile_update', 'Update matching profiles. target.q is an existing name, full phone or four trailing digits. allMatches applies the patch to all profiles selected by the explicit filter or by the most recent ambiguous lookup. Without allMatches, exactly one profile must be resolved. contact contains new identity values; noteAppend appends a note.', {
    ...writeFields, profileId: string, allMatches: boolean, expectedMatches: { type: 'integer' },
    noteAppend: string, target: { type: 'object', properties: selector, required: ['q'], additionalProperties: false },
    contact: { type: 'object', properties: contact, additionalProperties: false },
  }),
];

type Profile = Awaited<ReturnType<typeof createCustomerProfile>>;
type DateField = typeof CARD_DATE_FIELDS[number];
type Status = typeof CARD_STATUSES[number] | 'UNISSUED';
export type ProfileRow = {
  id: string; fullName: string | null; phoneSuffix: string | null; phone?: string;
  cardProductId: string | null; cardProductName: string | null; status: Status;
  issuedOn: string | null; spendDueOn: string | null; cancelDueOn: string | null; note?: string;
};
type DateRange = { dateField?: DateField; from?: string | null; to?: string | null };
export type ProfileResult =
  | ({ kind: 'count'; total: number; breakdown: boolean; statuses?: Partial<Record<Status, number>> } & DateRange)
  | ({ kind: 'daily'; days: { date: string; count: number }[]; earlierThrough: string | null } & DateRange)
  | { kind: 'profiles'; items: ProfileRow[]; total: number; first: number; last: number; hasNext: boolean; view?: SearchView }
  | { kind: 'products'; products: { id: string; name: string }[] }
  | { kind: 'write'; operation: 'create' | 'update'; status: 'applied' | 'already_applied'; items: ProfileRow[] }
  | { kind: 'error'; code: string; existingName?: string | null; existingProfiles?: number; nameMismatch?: boolean; items?: ProfileRow[] };

const pagingKey = createHmac('sha256', config.encryptionKey).update('chatbot:profile-page').digest('hex');
const errorResult = (code: string): ProfileResult => ({ kind: 'error', code });

function profileRow(p: Omit<Profile, 'canEdit'>, detail: boolean): ProfileRow {
  return {
    id: p.id,
    fullName: redactCardIdentifiers(p.contact.fullName),
    phoneSuffix: p.contact.phone?.replace(/\D/g, '').slice(-4) ?? null,
    ...(detail && p.contact.phone && { phone: p.contact.phone }),
    cardProductId: p.cardProductId,
    cardProductName: p.cardProductName,
    status: p.cardStatus ?? 'UNISSUED',
    issuedOn: p.issuedOn,
    spendDueOn: p.spendDueOn,
    cancelDueOn: p.cancelDueOn,
    ...(detail && p.note && { note: redactCardIdentifiers(p.note) }),
  };
}

function dateRange(input: ReturnType<typeof profileListInput>): DateRange {
  return { dateField: input.dateField, from: input.from && formatBusinessDate(input.from), to: input.to && formatBusinessDate(input.to) };
}

async function actorFor(i: Pick<RunInput, 'orgId' | 'principalId'>, tx?: TxClient) {
  const actor = await (tx ?? prisma).user.findFirst({
    where: { id: i.principalId, orgId: i.orgId, isActive: true }, select: { id: true, orgId: true, role: true },
  });
  if (!actor || !await userHasGrant(actor.id, 'contact', 'access', { orgId: actor.orgId, tx })) {
    throw new CustomerProfileError(403, 'CARD_PROFILE_FORBIDDEN', 'Bot chưa có quyền xem hồ sơ.');
  }
  return { ...actor, privacyWhere: privateNickContactFilter(actor.orgId) };
}

export function profileToolsFor(i: RunInput, enabled: boolean) {
  if (!enabled) return [];
  if (i.kind === 'owner') {
    return i.profileSessionEnabled && i.sessionId && i.recheck ? tools : [];
  }
  if (!i.accountId || !i.botId) return [];
  if (i.kind === 'simulation' || i.kind === 'draft_trial') return tools;
  return i.kind === 'customer' && i.profileChannel?.senderId && i.threadId ? tools : [];
}

async function lastProfileContext(i: RunInput, stepName: string, field: string) {
  if (i.kind === 'owner' ? !i.sessionId : !i.threadId || !i.profileChannel?.senderId) return null;
  const conversation = i.kind === 'owner'
    ? Prisma.sql`r.session_id=${i.sessionId!} AND r.kind='owner'`
    : Prisma.sql`r.thread_id=${i.threadId!} AND r.account_id=${i.accountId!} AND r.bot_id=${i.botId!}
      AND s.detail->>'senderId'=${i.profileChannel!.senderId}`;
  const [row] = await prisma.$queryRaw<{ value: string | null }[]>`
    SELECT s.detail->>${field} AS value FROM chatbot_steps s JOIN chatbot_runs r
    ON r.org_id=s.org_id AND r.id=s.run_id
    WHERE s.org_id=${i.orgId} AND ${conversation} AND r.assistant_id=${i.assistantId}
      AND r.principal_id=${i.principalId} AND r.revision_id=${i.revisionId!} AND s.name=${stepName}
      AND r.decision='reply' AND s.created_at>now()-interval '24 hours'
    ORDER BY s.id DESC LIMIT 1`;
  return row?.value ?? null;
}

type SearchPage = { query: Record<string, unknown>; page: number; limit: number; detail: boolean; view?: SearchView; hasNext: boolean };

async function applyWrite(i: RunInput, runId: string, name: string, write: (tx: TxClient) => Promise<Profile[]>): Promise<ProfileResult> {
  const ownerSession = i.kind === 'owner' && i.profileSessionEnabled && i.sessionId;
  const liveBot = i.kind === 'customer' && i.mode === 'auto' && sendsOn() && !!i.triggerIds?.length;
  if ((!ownerSession && !liveBot) || !i.recheck) {
    return errorResult('PREVIEW');
  }
  const { orgId, botId, threadId, accountId, revisionId, recheck, triggerIds } = i;
  return tenantTransaction(async tx => {
    let ingressThreadId: string | undefined;
    if (ownerSession) {
      const [session] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_sessions
        WHERE org_id=${orgId} AND id=${ownerSession} AND assistant_id=${i.assistantId}
          AND principal_id=${i.principalId} FOR SHARE`;
      if (!session) return errorResult('SCOPE_CHANGED');
    } else {
      const activeThread = await readThread(tx, orgId, threadId!, true);
      const bot = await loadBot(tx, orgId, botId!, true);
      if (!activeThread || activeThread.botId !== botId || activeThread.holdUntil && activeThread.holdUntil > new Date() ||
          !bot?.enabled || (activeThread.override ?? bot.mode) !== 'auto' || !sendsOn() ||
          bot.revision !== i.botRevision || bot.assistantRevisionId !== revisionId ||
          !bot.customerProfiles || !bot.accountIds.includes(accountId!)) return errorResult('SCOPE_CHANGED');
      ingressThreadId = activeThread.id;
    }
    const [published] = await tx.$queryRaw<{ revision: string | null }[]>`
      SELECT published_revision_id AS revision FROM chatbot_assistants
      WHERE org_id=${orgId} AND id=${i.assistantId} AND NOT archived FOR SHARE`;
    if (published?.revision !== revisionId || !await recheck()) return errorResult('SCOPE_CHANGED');
    const [run] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM chatbot_runs WHERE org_id=${orgId} AND id=${runId} AND decision='running' FOR UPDATE`;
    if (!run) return errorResult('SCOPE_CHANGED');
    const reserved = await tx.$executeRaw`INSERT INTO chatbot_operations(id,org_id,run_id,tool,status,detail)
      VALUES(${randomUUID()},${orgId},${runId},${name},'profile_applied','{}'::jsonb)
      ON CONFLICT(org_id,run_id,tool) DO NOTHING`;
    const operation = name === 'profile_create' ? 'create' : 'update';
    if (!reserved) return { kind: 'write', operation, status: 'already_applied', items: [] } satisfies ProfileResult;
    const saved = await write(tx);
    // A later message can replace the worker claim before the reply is queued.
    // Consume these inputs with the write so the next turn cannot replay it.
    if (ingressThreadId) await tx.$executeRaw`UPDATE chatbot_ingress SET covered=true
      WHERE org_id=${orgId} AND thread_id=${ingressThreadId} AND message_id=ANY(${triggerIds!}::text[])`;
    await tx.$executeRaw`UPDATE chatbot_operations SET contact_id=${saved[0].contact.id},
      detail=jsonb_build_object('profileId', ${saved[0].id}::text, 'profileIds', ${saved.map(item => item.id)}::text[])
      WHERE org_id=${orgId} AND run_id=${runId} AND tool=${name}`;
    return { kind: 'write', operation, status: 'applied', items: saved.map(item => profileRow(item, false)) } as const;
  });
}

export function openProfileTools(i: RunInput, runId: string) {
  let focus: string | null | undefined;
  let selection: string[] | undefined;
  const canRemember = i.profileChannel?.senderId || i.kind === 'owner' && i.sessionId;
  const contextStep = async (name: string, detail: Record<string, unknown>) => {
    if (canRemember) await step(i.orgId, runId, 'context', name, 'ok', { ...detail, senderId: i.profileChannel?.senderId ?? null });
  };
  const remember = async (id: string | null) => {
    focus = id;
    await contextStep('profile_focus', { profileId: focus });
  };
  const selectedProfile = () => focus === undefined ? lastProfileContext(i, 'profile_focus', 'profileId') : focus;
  const rememberSelection = async (ids: string[]) => {
    selection = ids;
    await contextStep('profile_selection', { ids: JSON.stringify(ids) });
  };
  const selectedProfiles = async () => {
    if (selection !== undefined) return selection;
    const saved = await lastProfileContext(i, 'profile_selection', 'ids');
    return saved ? JSON.parse(saved) as string[] : [];
  };
  const isGroup = i.profileChannel?.group === true || i.policyContext?.group === true;
  return async (name: string, input: Record<string, unknown>): Promise<ProfileResult> => {
    const body = redactProfileToolArguments(input);
    try {
      const actor = await actorFor(i);
      if (name === 'profile_products') {
        const products = await prisma.cardProduct.findMany({ where: { orgId: i.orgId, active: true },
          select: { id: true, name: true }, orderBy: { name: 'asc' }, take: 100 });
        return { kind: 'products', products };
      }
      if (name === 'profile_daily') {
        const filters = profileListInput({ ...body, dateField: body.dateField ?? 'createdOn', limit: 10 }, true);
        return { kind: 'daily', ...dateRange(filters), ...await dailyCustomerProfiles(actor, filters) };
      }
      if (name === 'profile_count') {
        const { breakdown, ...query } = body;
        const filters = profileListInput({ ...query, limit: 1 }, true);
        const { total, cardCounts } = await listCustomerProfiles(actor, filters, true);
        const statuses = filters.cardStatus ? { [filters.cardStatus]: total } : breakdown === true ? cardCounts : undefined;
        return { kind: 'count', total, breakdown: breakdown === true, statuses, ...dateRange(filters) };
      }
      if (name === 'profile_search') {
        const { detail, focused, view, all, nextPage, page, limit, ...query } = body;
        const searchView = searchViews.find(candidate => candidate === view);
        const detailed = detail === true && !searchView && !isGroup;
        if (focused === true && !query.q && nextPage !== true) {
          const id = await selectedProfile();
          if (!id) return errorResult('PROFILE_NOT_IDENTIFIED');
          const item = await getCustomerProfile(actor, id);
          await remember(item.id);
          return { kind: 'profiles', items: [profileRow(item, detailed)], total: 1, first: 1, last: 1, hasNext: false, view: searchView };
        }
        const maxPageSize = i.kind === 'owner' ? 100 : 10;
        let queryInput = profileListInput({
          ...query, ...(page !== undefined && { page }), limit: all === true ? maxPageSize : limit ?? 10,
        }, true);
        let options = { query, detail: detailed, view: searchView };
        if (nextPage === true) {
          const stored = await lastProfileContext(i, 'profile_page', 'pageState');
          if (!stored) return errorResult('PROFILE_PAGE_UNKNOWN');
          const last = JSON.parse(decrypt(stored, pagingKey)) as SearchPage;
          if (!last.hasNext) return errorResult('PROFILE_PAGE_COMPLETE');
          queryInput = profileListInput({ ...last.query, page: last.page + 1, limit: last.limit }, true);
          options = { query: last.query, detail: last.detail && !isGroup, view: last.view };
        }
        const pageSize = Math.min(queryInput.limit, maxPageSize);
        const { items, total } = await listCustomerProfiles(actor, { ...queryInput, limit: pageSize }, true);
        const first = (queryInput.page - 1) * pageSize + 1;
        const hasNext = queryInput.page * pageSize < total;
        await remember(total === 1 ? items[0]?.id ?? null : null);
        if (typeof options.query.q === 'string') {
          await rememberSelection(items.length === total ? items.map(item => item.id) : []);
        }
        if (!options.view) {
          const state = { ...options, page: queryInput.page, limit: pageSize, hasNext } satisfies SearchPage;
          await contextStep('profile_page', { pageState: encrypt(JSON.stringify(state), pagingKey) });
        }
        return { kind: 'profiles', items: items.map(item => profileRow(item, options.detail)), total,
          first: items.length ? first : 0, last: items.length ? first + items.length - 1 : 0, hasNext, view: options.view };
      }
      if (name === 'profile_create') {
        const { reuseExisting, ...fields } = body;
        const data = createProfileInput(fields);
        const phoneKey = createHmac('sha256', pagingKey).update(normalizePhone(data.phone)!).digest('hex');
        const previouslyReported = reuseExisting === true &&
          phoneKey === await lastProfileContext(i, 'profile_duplicate', 'phoneKey');
        try {
          const result = await applyWrite(i, runId, name, async tx => [
            await createCustomerProfile(await actorFor(i, tx), data, tx, {
              preventPhoneReuse: !previouslyReported, matchExistingName: true,
            }),
          ]);
          if (result.kind === 'write' && result.items[0]) await remember(result.items[0].id);
          return result;
        } catch (error) {
          if (!(error instanceof ProfilePhoneInUse)) throw error;
          await contextStep('profile_duplicate', { phoneKey });
          return { kind: 'error', code: error.code, existingName: redactCardIdentifiers(error.existing.name),
            existingProfiles: error.existing.profiles, nameMismatch: error.existing.nameMismatch };
        }
      }
      if (name !== 'profile_update') return errorResult('PROFILE_TOOL_UNAVAILABLE');
      const { profileId, target, allMatches, expectedMatches, noteAppend, ...changes } = body;
      let ids: string[] = [];
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        const { issuedOn, ...match } = target as Record<string, unknown>;
        if (!match.q) return errorResult('PROFILE_NOT_IDENTIFIED');
        const { items, total } = await listCustomerProfiles(actor, profileListInput({
          ...match, ...(issuedOn !== undefined && { dateField: 'issuedOn', from: issuedOn, to: issuedOn }), limit: allMatches === true ? 100 : 5,
        }, true), true);
        if (!total) return errorResult('CARD_PROFILE_NOT_FOUND');
        if (total > 1 && (allMatches !== true || items.length !== total)) {
          await remember(null);
          await rememberSelection(items.length === total ? items.map(item => item.id) : []);
          return { kind: 'error', code: 'PROFILE_SELECTION_REQUIRED', items: items.map(item => profileRow(item, false)) };
        }
        ids = items.map(item => item.id);
      } else if (allMatches === true) {
        ids = await selectedProfiles();
      } else {
        const id = await selectedProfile();
        if (id) ids = [id];
      }
      if (!ids.length || profileId !== undefined && (ids.length !== 1 || profileId !== ids[0]))
        return errorResult('PROFILE_NOT_IDENTIFIED');
      if (expectedMatches !== undefined && ids.length !== expectedMatches)
        return { kind: 'error', code: 'PROFILE_SELECTION_CHANGED', existingProfiles: ids.length };

      const patch = Object.keys(changes).length ? updateProfileInput(changes) : undefined;
      const append = noteAppend === undefined ? undefined : updateProfileInput({ note: noteAppend }).data.note;
      if (!patch && !append) return errorResult('PROFILE_CHANGE_REQUIRED');
      const result = await applyWrite(i, runId, name, async tx => {
        const writer = await actorFor(i, tx);
        if (patch?.contact && ids.length > 1) {
          const contacts = await tx.customerCardProfile.findMany({
            where: { orgId: i.orgId, id: { in: ids } }, select: { contactId: true },
          });
          await lockProfileContacts(tx, i.orgId, contacts.map(row => row.contactId));
        }
        const updated: Profile[] = [];
        for (const id of [...new Set(ids)].sort()) {
          updated.push(await updateCustomerProfile(writer, id, patch?.data ?? {}, {
            tx, contact: patch?.contact, noteAppend: append ?? undefined,
          }));
        }
        return updated;
      });
      if (result.kind === 'write' && result.items.length)
        await remember(result.items.length === 1 ? result.items[0].id : null);
      return result;
    } catch (error) {
      if (error instanceof CustomerProfileError) return errorResult(error.code);
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return errorResult('CARD_PROFILE_CONTACT_CONFLICT');
      throw error;
    }
  };
}
