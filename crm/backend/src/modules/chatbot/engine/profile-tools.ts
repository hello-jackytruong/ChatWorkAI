import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma, tenantTransaction, type TxClient } from '../../../shared/database/prisma-client.js';
import type { ModelTool } from '../../ai/providers/openai-compat.js';
import { CustomerProfileError, SPENDING_STATUSES, validateProfileDates } from '../../customer-profiles/customer-card-rules.js';
import { contactInfoInput, createProfileInput, profileListInput, updateProfileInput } from '../../customer-profiles/customer-profile-input.js';
import {
  countCustomerProfiles, createCustomerProfile, getCustomerProfile, listCustomerProfiles,
  privateNickContactFilter, profileContactVersion, profileCreationTarget, updateCustomerProfile, updateProfileContact,
} from '../../customer-profiles/customer-profile-service.js';
import { userHasGrant } from '../../rbac/permission-group-service.js';
import { redactCardIdentifiers, redactProfileToolArguments, type ProfileConfirmation } from '../profile-identifiers.js';
import { withTenant } from '../../../shared/tenant/tenant-context.js';
import { loadBot, readThread, sendsOn } from '../store.js';
import { step, type RunInput } from './store.js';

const string = { type: 'string' };
const nullableString = { type: ['string', 'null'] };
const enumeration = (...values: string[]) => ({ type: 'string', enum: values });
const profileFields = {
  company: nullableString, cccdLast6: nullableString, cardProductId: nullableString,
  creditLimit: { type: ['integer', 'null'] },
  submittedOn: nullableString, approvedOn: nullableString, issuedOn: nullableString, activatedOn: nullableString,
  status: enumeration('SUBMITTED', 'NEEDS_INFO', 'APPROVED', 'REJECTED'),
  spendingStatus: enumeration(...SPENDING_STATUSES),
};
const countFields = {
  cardProductId: string, status: profileFields.status, spendingStatus: profileFields.spendingStatus,
  activationStatus: enumeration('ACTIVATED', 'NO_DEADLINE', 'PENDING', 'OVERDUE'),
  unactivated: enumeration('APPROVED_ONLY', 'ALL'),
};

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ModelTool {
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

const tools = [
  tool('profile_count', 'Count CRM card profiles. For chưa kích hoạt set unactivated=APPROVED_ONLY unless explicitly asked for all. Use activationStatus PENDING or OVERDUE for deadlines. Use spendingStatus NOT_SPENT, SPENT or UNKNOWN for manually recorded spending. Do not infer transactions or amounts.', countFields),
  tool('profile_search', 'Find profiles by name or phone (q) and/or exact six-digit CCCD suffix (cccdLast6). Ask for clarification when multiple profiles match.', { q: string, cccdLast6: string }),
  tool('profile_products', 'List active card products. Use a returned id when selecting a product.', {}),
  tool('profile_create', 'Propose creating a card profile. Obtain name and phone first. Only the last six CCCD digits are allowed. Dates use YYYY-MM-DD.', {
    ...profileFields, fullName: string, phone: string, email: nullableString,
  }, ['fullName', 'phone']),
  tool('profile_update', 'Propose modifying the unique profile found by profile_search, or the last uniquely identified profile for “hồ sơ này”. Omit profileId to use that focus. Ask for the approval date if approving. Dates use YYYY-MM-DD.', {
    ...profileFields, profileId: string,
  }),
  tool('profile_contact_update', 'Propose changing the linked contact name, phone or email. Use the uniquely identified profile, or omit profileId for “hồ sơ này”. Profile status is updated by profile_update.', {
    profileId: string, fullName: string, phone: string, email: nullableString,
  }),
];

const fieldLabels: Record<string, string> = {
  fullName: 'Họ tên', phone: 'SĐT', email: 'Email', company: 'Công ty', cccdLast6: 'CCCD (6 số cuối)',
  cardProductId: 'Dòng thẻ', creditLimit: 'Hạn mức', submittedOn: 'Ngày nộp', approvedOn: 'Ngày duyệt',
  spendingStatus: 'Ghi nhận chi tiêu', issuedOn: 'Ngày ra thẻ', activatedOn: 'Ngày kích hoạt', status: 'Trạng thái hồ sơ',
};
const statusLabels: Record<string, string> = {
  SUBMITTED: 'Đã nộp', NEEDS_INFO: 'Cần bổ sung', APPROVED: 'Đã duyệt', REJECTED: 'Từ chối',
  UNKNOWN: 'Chưa có dữ liệu chi tiêu', NOT_SPENT: 'Chưa chi tiêu', SPENT: 'Đã chi tiêu',
  ACTIVATED: 'Đã kích hoạt', NO_DEADLINE: 'Chưa có hạn', PENDING: 'Còn hạn kích hoạt', OVERDUE: 'Quá hạn kích hoạt',
};
const writeTools = new Set(['profile_create', 'profile_update', 'profile_contact_update']);
export const profileConfirmationUnavailable = 'Yêu cầu không còn hiệu lực. Hãy tra cứu rồi tạo yêu cầu mới.';
type Proposal = {
  code: string;
  senderId: string;
  body: Record<string, unknown>;
  profileId?: string;
  version?: string;
  contactVersion?: string;
  createTarget?: { id: string; version: string } | null;
};
type ProfileResult = { output?: unknown; reply?: string; readReply?: string };

export const profileInstructions = [
  'Các tool hồ sơ dùng dữ liệu CRM. Chỉ gọi khi người dùng yêu cầu.',
  'CCCD đã che phần đầu bằng dấu •. Ghép đúng 6 chữ số cuối, gồm cả số 0. Dãy che bằng dấu ? là chưa rõ SĐT hay CCCD: hỏi lại và yêu cầu người dùng ghi nhãn rõ, chưa gọi công cụ với dãy đó.',
  'Luôn tìm người được nêu tên/SĐT/CCCD trước khi sửa. Chỉ dùng lại hồ sơ trước đó nếu người dùng nói “hồ sơ này”, “khách này” hoặc tương đương. Nếu có nhiều kết quả, hỏi thêm.',
  'Tạo/sửa chỉ lập đề xuất. Tin xác nhận cần người dùng gửi, không được tự xác nhận.',
  '“Trạng thái hồ sơ” khác giai đoạn pipeline của liên hệ.',
].join(' ');

async function actorFor(i: Pick<RunInput, 'orgId' | 'principalId'>, tx?: TxClient) {
  const actor = await (tx ?? prisma).user.findFirst({
    where: { id: i.principalId, orgId: i.orgId, isActive: true }, select: { id: true, orgId: true, role: true },
  });
  if (!actor || !await userHasGrant(actor.id, 'contact', 'access', { orgId: actor.orgId, tx }))
    throw new CustomerProfileError(403, 'CARD_PROFILE_FORBIDDEN', 'Bot chưa có quyền xem hồ sơ.');
  return { ...actor, privacyWhere: privateNickContactFilter(actor.orgId) };
}

function display(value: unknown) {
  return redactCardIdentifiers(statusLabels[String(value)] ?? String(value ?? 'Bỏ trống')).slice(0, 240);
}

export function selectedProfileGroup(i: RunInput) {
  if (i.profileChannel) return i.profileChannel.group && i.profileChannel.selectedGroup;
  const ctx = i.policyContext;
  return !!ctx?.group && (i.kind === 'simulation' && i.assumeAllowed === true ||
    (i.botConfig?.groups.some(group => group.accountId === ctx.accountId && group.chatId === ctx.chatId) ?? false));
}

export function profileToolsFor(i: RunInput, enabled: boolean) {
  if (!enabled || !i.accountId || !i.botId) return [];
  if (i.kind === 'simulation' || i.kind === 'draft_trial') return i.policyContext?.group
    ? (selectedProfileGroup(i) ? tools : []) : tools;
  if (i.kind !== 'customer' || !i.profileChannel?.senderId || !i.threadId) return [];
  return !i.profileChannel.group || selectedProfileGroup(i) ? tools : [];
}

async function focusFromHistory(i: RunInput) {
  const [row] = await prisma.$queryRaw<{ profileId: string | null }[]>`
    SELECT s.detail->>'profileId' AS "profileId" FROM chatbot_steps s JOIN chatbot_runs r
    ON r.org_id=s.org_id AND r.id=s.run_id
    WHERE s.org_id=${i.orgId} AND r.thread_id=${i.threadId!} AND r.account_id=${i.accountId!}
      AND r.bot_id=${i.botId!} AND r.principal_id=${i.principalId} AND r.revision_id=${i.revisionId!}
      AND s.name='profile_focus' AND s.detail->>'senderId'=${i.profileChannel!.senderId}
      AND r.decision='reply' AND s.created_at>now()-interval '30 minutes'
    ORDER BY s.id DESC LIMIT 1`;
  return row?.profileId ?? null;
}

function countArguments(body: Record<string, unknown>) {
  const { unactivated, ...args } = body;
  if (Object.keys(args).some(key => !Object.hasOwn(countFields, key)) ||
    (unactivated !== undefined && unactivated !== 'APPROVED_ONLY' && unactivated !== 'ALL') ||
    (unactivated && args.activationStatus === 'ACTIVATED'))
    throw new CustomerProfileError(400, 'CARD_PROFILE_FILTER', 'Bộ lọc báo cáo không hợp lệ.');
  return { query: profileListInput({ ...args, ...(unactivated === 'APPROVED_ONLY' && { status: 'APPROVED' }) }, true), unactivated };
}

export function openProfileTools(i: RunInput, runId: string, question: string) {
  const group = i.profileChannel?.group === true || i.policyContext?.group === true;
  const foldedQuestion = question.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
  const usePriorFocus = /\b(?:(?:ho so|khach(?: hang)?|nguoi) (?:nay|do|tren)|this profile)\b/.test(foldedQuestion);
  let focus: string | null | undefined;
  return async (name: string, input: Record<string, unknown>): Promise<ProfileResult> => {
    const body = redactProfileToolArguments(input);
    try {
      if (group && !selectedProfileGroup(i)) return { reply: profileConfirmationUnavailable };
      const actor = await actorFor(i);
      if (name === 'profile_count') {
        const { query, unactivated } = countArguments(body);
        const counts = await countCustomerProfiles(actor, query, Boolean(unactivated));
        const labels = [
          ...(query.status ? [statusLabels[query.status]] : []),
          ...(query.activationStatus ? [statusLabels[query.activationStatus]] : []),
          ...(unactivated ? ['chưa kích hoạt'] : []),
          ...(query.spendingStatus ? [statusLabels[query.spendingStatus]] : []),
        ];
        const reply = 'Hồ sơ' + (labels.length ? ' · ' + labels.join(' · ') : '') + ': ' + counts.total +
          (unactivated ? ` (còn hạn: ${counts.pending}, quá hạn: ${counts.overdue}, chưa có hạn: ${counts.noDeadline})` : '') + '.' +
          (query.spendingStatus ? ' Theo ghi nhận CRM. Chưa có dữ liệu chi tiêu: ' + counts.spendingCounts.UNKNOWN + '.' : '');
        return { reply };
      }
      if (name === 'profile_products') {
        return { output: await prisma.cardProduct.findMany({ where: { orgId: i.orgId, active: true },
          select: { id: true, name: true }, orderBy: { name: 'asc' }, take: 100 }) };
      }
      if (name === 'profile_search') {
        if ((!body.q && !body.cccdLast6) || Object.keys(body).some(key => key !== 'q' && key !== 'cccdLast6'))
          throw new CustomerProfileError(400, 'CARD_PROFILE_LOOKUP', 'Cần tên, SĐT hoặc đúng sáu số cuối CCCD.');
        const result = await listCustomerProfiles(actor, profileListInput({ ...body, limit: 5 }, true), true);
        focus = result.total === 1 ? result.items[0].id : null;
        if (i.profileChannel?.senderId)
          await step(i.orgId, runId, 'context', 'profile_focus', 'ok', { profileId: focus, senderId: i.profileChannel.senderId });
        if (focus) {
          if (group) return { output: { total: 1 }, readReply: 'Đã xác định một hồ sơ. Bạn có thể yêu cầu sửa hoặc nhắn riêng để xem chi tiết.' };
          const profile = result.items[0];
          const details = [
            display(profile.contact.fullName), profile.contact.phone && 'SĐT: ' + profile.contact.phone,
            profile.contact.email && 'Email: ' + profile.contact.email,
            profile.company && 'Công ty: ' + profile.company,
            profile.cccdLast6 && 'CCCD (6 số cuối): ' + profile.cccdLast6,
            profile.cardProductName && 'Dòng thẻ: ' + profile.cardProductName,
            profile.creditLimit != null && 'Hạn mức: ' + profile.creditLimit.toLocaleString('vi-VN') + ' ₫',
            'Hồ sơ: ' + statusLabels[profile.status],
            'Kích hoạt: ' + statusLabels[profile.activationStatus],
            profile.activationDueOn && 'Hạn kích hoạt: ' + profile.activationDueOn,
            profile.activatedOn && 'Ngày kích hoạt: ' + profile.activatedOn,
            'Chi tiêu: ' + statusLabels[profile.spendingStatus],
          ];
          const { updatedAt, ...visible } = profile;
          return { output: { total: 1, profile: visible }, readReply: details.filter(Boolean).join('\n') };
        }
        if (!result.total) return { reply: 'Không tìm thấy hồ sơ khớp. Hãy kiểm tra tên, SĐT hoặc 6 số cuối CCCD.' };
        return { reply: 'Có ' + result.total + ' hồ sơ khớp. Hãy cung cấp thêm tên hoặc SĐT để xác định đúng hồ sơ.' };
      }
      if (!writeTools.has(name)) return { reply: profileConfirmationUnavailable };
      const { profileId: requested, ...fields } = body;
      const id = name === 'profile_create' ? undefined : (focus === undefined && usePriorFocus && i.kind === 'customer' ? await focusFromHistory(i) : focus);
      if (name !== 'profile_create' && (!id || (requested !== undefined && requested !== id))) {
        return { reply: 'Hãy tra cứu để xác định đúng một hồ sơ trước khi sửa.' };
      }
      const current = id ? await getCustomerProfile(actor, id) : undefined;
      if (current && !current.canEdit) return { reply: 'Bot chưa có quyền sửa hồ sơ này.' };
      let createTarget: Awaited<ReturnType<typeof profileCreationTarget>> | undefined;
      if (name === 'profile_create') {
        const input = createProfileInput(fields);
        const existing = await listCustomerProfiles(actor, profileListInput({ q: input.phone, limit: 1 }, true));
        if (existing.total) return { reply: 'SĐT này đã có hồ sơ. Hãy tra cứu hồ sơ hiện có để cập nhật.' };
        createTarget = await profileCreationTarget(actor, input);
        validateProfileDates({
          status: input.data.status ?? 'SUBMITTED',
          submittedOn: input.data.submittedOn ?? null, approvedOn: input.data.approvedOn ?? null,
          issuedOn: input.data.issuedOn ?? null, activatedOn: input.data.activatedOn ?? null,
        });
      } else if (name === 'profile_update' && current) {
        const { data } = updateProfileInput(fields);
        const dateFields = {
          submittedOn: current.submittedOn, approvedOn: current.approvedOn, issuedOn: current.issuedOn, activatedOn: current.activatedOn,
        };
        const dates = Object.fromEntries(Object.entries(dateFields).map(([key, value]) => [key, value && new Date(value)]));
        validateProfileDates({ status: current.status, submittedOn: null, approvedOn: null, issuedOn: null, activatedOn: null,
          ...dates, ...data });
      }
      else contactInfoInput(fields);
      const productId = typeof fields.cardProductId === 'string' ? fields.cardProductId : null;
      const product = productId ? await prisma.cardProduct.findFirst({ where: { id: productId, orgId: i.orgId, active: true },
        select: { name: true } }) : null;
      if (productId && !product) return { reply: 'Dòng thẻ không hợp lệ hoặc đã ngừng dùng.' };
      const changes = Object.entries(fields).map(([key, value]) => {
        if (group && ['fullName', 'phone', 'email', 'company', 'cccdLast6', 'creditLimit'].includes(key))
          return (fieldLabels[key] ?? key) + ': đã sẵn sàng để lưu';
        const old = name === 'profile_contact_update' ? current?.contact[key as keyof NonNullable<typeof current>['contact']] :
          current?.[key as keyof typeof current];
        return (fieldLabels[key] ?? key) + ': ' + (current ? display(old) + ' → ' : '') +
          (key === 'cardProductId' && product ? display(product.name) : display(value));
      }).join('\n');
      const summary = (group ? (current ? 'Đề xuất sửa một hồ sơ' : 'Đề xuất tạo hồ sơ') + ' · SĐT đuôi ' +
        (String(fields.phone ?? current?.contact.phone ?? '').replace(/\D/g, '').slice(-4) || 'chưa có') :
        current ? 'Hồ sơ ' + display(current.contact.fullName) + ' · SĐT đuôi ' +
        (current.contact.phone?.replace(/\D/g, '').slice(-4) ?? 'chưa có') : createTarget ? 'Tạo hồ sơ cho khách đã có: ' + display(createTarget.fullName) : 'Tạo hồ sơ mới') + '\n' + changes;
      if (i.kind !== 'customer' || i.mode !== 'auto' || !sendsOn()) return { reply: summary + '\nChế độ nháp. Chưa ghi vào CRM.' };
      const code = randomBytes(4).toString('hex');
      const detail: Proposal = { code, senderId: i.profileChannel!.senderId,
        body: fields,
        ...(createTarget !== undefined && { createTarget: createTarget ? { id: createTarget.id, version: createTarget.version } : null }),
        ...(id && { profileId: id, version: current!.updatedAt }),
        ...(current && name === 'profile_contact_update' && { contactVersion: profileContactVersion(current.contact) }) };
      const saved = await prisma.$executeRaw`INSERT INTO chatbot_operations(id,org_id,run_id,tool,status,detail,contact_id)
        SELECT ${randomUUID()},org_id,id,${name},'profile_pending',${JSON.stringify(detail)}::jsonb,${current?.contact.id ?? null}
        FROM chatbot_runs WHERE org_id=${i.orgId} AND id=${runId} AND decision='running'
        ON CONFLICT(org_id,run_id,tool) DO NOTHING`;
      return { reply: saved ? summary + '\nTrả lời trực tiếp tin này bằng “OK” hoặc gửi “Xác nhận ' + code.toUpperCase() +
        '” trong 10 phút. Để bỏ, gửi “Hủy ' + code.toUpperCase() + '”.' : profileConfirmationUnavailable };
    } catch (error) {
      if (error instanceof CustomerProfileError) return { reply: error.message };
      throw error;
    }
  };
}

function proposalDelivery(remoteId: string) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM chatbot_deliveries d JOIN messages m ON m.id=d.message_id AND m.conversation_id=d.thread_id
    WHERE d.org_id=o.org_id AND d.run_id=o.run_id AND d.bot_id=r.bot_id AND d.account_id=r.account_id
      AND d.thread_id=r.thread_id AND d.action_type='text' AND d.remote_id=${remoteId}
      AND d.status IN ('accepted','delivered','read') AND NOT m.is_deleted
  )`;
}

export async function knownProfileConfirmation(i: RunInput, command: ProfileConfirmation) {
  if (!i.botId || !i.accountId || !i.threadId || !i.profileChannel?.senderId) return false;
  return withTenant(i.orgId, async () => {
    const [found] = await prisma.$queryRaw<{ known: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM chatbot_operations o JOIN chatbot_runs r ON r.org_id=o.org_id AND r.id=o.run_id
        WHERE o.org_id=${i.orgId} AND r.bot_id=${i.botId!} AND r.account_id=${i.accountId!} AND r.thread_id=${i.threadId!}
          AND ${'code' in command
            ? Prisma.sql`o.detail->>'senderId'=${i.profileChannel!.senderId} AND o.detail->>'code'=${command.code}`
            : proposalDelivery(command.quoteRemoteId)}
          AND o.status IN ('profile_pending','profile_applied','profile_cancelled')) AS known`;
    return found?.known === true;
  });
}

export async function confirmProfileTool(i: RunInput, revisionId: string | null, command: ProfileConfirmation) {
  if (i.kind !== 'customer' || (i.profileChannel?.group && !selectedProfileGroup(i)) || i.mode !== 'auto' || !sendsOn() ||
    !revisionId || !i.recheck || !i.botId || !i.threadId || !i.accountId || !i.profileChannel?.senderId)
    return profileConfirmationUnavailable;
  const channel = i.profileChannel;
  const botId = i.botId;
  const threadId = i.threadId;
  const recheck = i.recheck;
  try {
    return await withTenant(i.orgId, () => tenantTransaction(async tx => {
      const thread = await readThread(tx, i.orgId, threadId, true);
      const bot = await loadBot(tx, i.orgId, botId, true);
      if (!bot) return profileConfirmationUnavailable;
      const [published] = await tx.$queryRaw<{ revision: string | null }[]>`
        SELECT published_revision_id AS revision FROM chatbot_assistants
        WHERE org_id=${i.orgId} AND id=${bot.assistantId} AND NOT archived FOR SHARE`;
      if (!thread || thread.botId !== botId || (thread.override ?? bot?.mode) !== 'auto' ||
        !bot.enabled || bot.revision !== i.botRevision || published?.revision !== revisionId ||
        bot.assistantRevisionId !== revisionId || bot.customerProfiles !== true || !bot.accountIds.includes(i.accountId!) ||
        thread.holdUntil && thread.holdUntil > new Date() || !await recheck()) return profileConfirmationUnavailable;
      const [op] = await tx.$queryRaw<{ id: string; tool: string; status: string; detail: Proposal }[]>`
        SELECT o.id,o.tool,o.status,o.detail FROM chatbot_operations o JOIN chatbot_runs r ON r.org_id=o.org_id AND r.id=o.run_id
        WHERE o.org_id=${i.orgId} AND r.bot_id=${botId} AND r.bot_revision=${i.botRevision!}
          AND r.revision_id=${revisionId} AND r.thread_id=${threadId} AND r.account_id=${i.accountId!}
          AND r.principal_id=${i.principalId} AND r.decision='reply'
          AND o.detail->>'senderId'=${channel.senderId}
          AND ${'code' in command ? Prisma.sql`o.detail->>'code'=${command.code}` : proposalDelivery(command.quoteRemoteId)}
          AND o.status IN ('profile_pending','profile_applied','profile_cancelled')
          AND o.created_at>now()-interval '10 minutes'
        ORDER BY o.created_at DESC LIMIT 1 FOR UPDATE OF o`;
      if (!op || !writeTools.has(op.tool)) return profileConfirmationUnavailable;
      if (op.status === 'profile_applied') return 'Yêu cầu này đã được lưu vào CRM.';
      if (op.status === 'profile_cancelled') return 'Yêu cầu này đã được hủy.';
      if (command.approve) {
        const actor = await actorFor(i, tx);
        if (op.tool === 'profile_create') await createCustomerProfile(actor, createProfileInput(op.detail.body), tx, op.detail.createTarget);
        else if (op.tool === 'profile_update') await updateCustomerProfile(actor, op.detail.profileId!,
          updateProfileInput(op.detail.body).data, op.detail.version, tx);
        else await updateProfileContact(actor, op.detail.profileId!, contactInfoInput(op.detail.body),
          op.detail.version!, op.detail.contactVersion!, tx);
      }
      await tx.$executeRaw`UPDATE chatbot_operations SET status=${command.approve ? 'profile_applied' : 'profile_cancelled'},
        approved_by=${command.approve ? i.principalId : null} WHERE id=${op.id} AND org_id=${i.orgId}`;
      return command.approve ? 'Đã lưu thay đổi vào CRM.' : 'Đã hủy yêu cầu.';
    }));
  } catch (error) {
    if (error instanceof CustomerProfileError) return error.message;
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
      return 'SĐT hoặc hồ sơ đã tồn tại. Hãy tra cứu lại.';
    throw error;
  }
}
