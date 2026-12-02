import type { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { DISPLAYABLE_NICK_WHERE, getZaloScope } from '../zalo/zalo-scope.js';
import { hasZaloAccess } from '../zalo/zalo-access-middleware.js';
import { assertContactVisible, contactWriteWhere, getContactScope } from '../contacts/contact-scope.js';
import { patCrmAppointmentSourceWhere, patCrmContactPrivacyWhere, patCrmNickWhere } from '../contacts/pat-crm-scope.js';
import { buildPrivacyContext, canSeeConversationContent, isBlurContaminated } from '../privacy/redact.js';
import { DailyQuotaExceeded } from '../chatbot/engine/quota.js';
import { AiError } from './ai-errors.js';
import { safeParseEntities } from './schemas/extracted-entities.js';
import { getAiConfig, getAiUsage, updateAiConfig, updateAiAssistantConfig, generateAiOutput, type AiTaskType, aiFormatRichText, aiGenerateSalesHandoffMessage } from './ai-service.js';
// M53 2026-05-30 — Trợ Lý AI Virtual Chat
import { DEFAULT_VIRTUAL_CHAT_PROMPT } from './prompts/virtual-chat-assistant.js';
import { getAvailableProviders, isValidProvider, resolveProviderConnection, updateProviderConnection } from './provider-registry.js';
import { listProviderModels, invalidateModelCache } from './providers/list-models.js';
import { logger } from '../../shared/utils/logger.js';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';

type Nick = { privacyMode: string; ownerUserId: string };
const settingsRead = { preHandler: requireGrant('ai', 'edit') };
const settingsWrite = settingsRead;
const conversationRead = { preHandler: [requireGrant('ai', 'access'), requireGrant('conversation', 'access')] };
const isPat = (request: FastifyRequest) => request.mcpProvenance?.source === 'pat';
const patNickWhere = (request: FastifyRequest) => isPat(request)
  ? { zaloAccountId: { in: [...request.mcpPatNickScope ?? []] } }
  : {};

function configStatus({ provider, model, maxDaily, enabled }: Awaited<ReturnType<typeof getAiConfig>>) {
  return { provider, model, maxDaily, enabled };
}

async function authorizeAiStatus(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.id;
  if (!userId) {
    reply.status(401).send({ error: 'Unauthorized' });
    return null;
  }
  const mcp = request.headers['x-zalocrm-mcp-credential'] !== undefined || request.headers['x-zalocrm-mcp-client'] === 'stdio';
  if (await userHasGrant(userId, 'ai', 'edit')) return mcp ? 'status' : 'settings';
  if (!mcp && await userHasGrant(userId, 'ai', 'access')) return 'status';
  reply.status(403).send({ error: 'Bạn không có quyền truy cập cấu hình AI', code: 'RBAC_FORBIDDEN' });
  return null;
}

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AiError('AI_INPUT_INVALID');
  return body as Record<string, unknown>;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w:-]{1,160}$/.test(value);
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !value.includes('\0');
}

function inputFields(body: Record<string, unknown>, schema: Record<string, (value: unknown) => boolean>) {
  if (!Object.entries(body).every(([field, value]) => Object.hasOwn(schema, field) && schema[field](value))) {
    throw new AiError('AI_INPUT_INVALID');
  }
}

function contactAccessArgs(user: NonNullable<FastifyRequest['user']>, contactId: string) {
  return { userId: user.id, orgId: user.orgId, legacyRole: user.role, contactId };
}

function privacyDenied(reply: FastifyReply) {
  return reply.status(403).send({
    error: 'Nick này đang bật Riêng tư — chỉ chính chủ đã mở khoá mới dùng được AI trên hội thoại này.',
    code: 'PRIVACY_LOCKED',
  });
}

async function assertSourceAccess(request: FastifyRequest, reply: FastifyReply, source: { zaloAccountId: string; zaloAccount: Nick }) {
  const user = request.user!;
  const scope = await getZaloScope(user.id, user.orgId, user.role);
  const { zaloAccountId } = source;
  if ((isPat(request) && (!request.mcpPatNickScope?.includes(zaloAccountId) || source.zaloAccount.privacyMode !== 'sub')) ||
    !scope.displayableIds.includes(zaloAccountId) || !(await hasZaloAccess({
    userId: user.id, orgId: user.orgId, role: user.role, zaloAccountId, minPermission: 'read',
  }))) {
    reply.status(403).send({ error: 'Không có quyền truy cập tài khoản Zalo này', code: 'AI_SOURCE_FORBIDDEN' });
    return false;
  }
  if (!canSeeConversationContent(source, await buildPrivacyContext(request))) {
    privacyDenied(reply);
    return false;
  }
  return true;
}

function sendHandledError(reply: FastifyReply, err: unknown, fallback: string) {
  if (err instanceof AiError) return reply.status(err.statusCode).send({ error: err.message, code: err.code });
  if (err instanceof DailyQuotaExceeded) return reply.status(429).send({ error: 'AI daily quota exceeded', code: 'AI_QUOTA_EXCEEDED' });
  if (err instanceof Error && err.message === 'AI is disabled for this organization') {
    return sendHandledError(reply, new AiError('AI_DISABLED'), fallback);
  }
  logger.error('[ai] %s', fallback);
  return reply.status(500).send({ error: fallback });
}

async function sendConversationOutput(request: FastifyRequest, reply: FastifyReply, type: AiTaskType, conversationId: unknown, messageId?: unknown) {
  if (!isId(conversationId) || messageId !== undefined && !isId(messageId)) throw new AiError('AI_INPUT_INVALID');
  const orgId = request.user!.orgId;
  const source = await prisma.conversation.findFirst({
    where: { id: conversationId, orgId, deletedAt: null, ...patNickWhere(request),
      zaloAccount: { ...DISPLAYABLE_NICK_WHERE, orgId } },
    select: { zaloAccountId: true, zaloAccount: { select: { privacyMode: true, ownerUserId: true } } },
  });
  if (!source) throw new AiError('AI_SOURCE_NOT_FOUND');
  if (!(await assertSourceAccess(request, reply, source))) return;
  if (messageId && !(await prisma.message.findFirst({
    where: { id: messageId, conversationId, isDeleted: false }, select: { id: true },
  }))) throw new AiError('AI_SOURCE_NOT_FOUND');
  return generateAiOutput({ orgId, conversationId, messageId, type });
}

const scalarSuggestionFields = new Set(['fullName', 'gender', 'birthYear', 'occupation', 'incomeRange', 'province', 'district', 'ward', 'source']);
const applyFields = new Set([...scalarSuggestionFields, 'tags', 'propertyNeed']);

function getAppliedSuggestionValues(metadata: unknown): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object' || !('extracted' in metadata)) return null;
  const parsed = safeParseEntities(metadata.extracted);
  if (!parsed.success) return null;
  const { gender, leadSource, ...values } = parsed.data;
  return { ...values, gender: gender === 'M' ? 'male' : gender === 'F' ? 'female' : undefined, source: leadSource };
}

function validateAcceptedFields(input: unknown[], values: Record<string, unknown>) {
  const fields = new Set<string>();
  return input.map((item) => {
    if (!item || typeof item !== 'object' || !('field' in item) || !('value' in item) || typeof item.field !== 'string') {
      throw new AiError('AI_INPUT_INVALID');
    }
    const { field, value } = item;
    if (!applyFields.has(field) || fields.has(field) || value == null || value === '' || !isDeepStrictEqual(value, values[field]) ||
        field === 'fullName' && isBlurContaminated(value as string)) {
      throw new AiError('AI_INPUT_INVALID');
    }
    fields.add(field);
    return { field, value };
  });
}

export async function aiRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);

  app.get('/api/v1/ai/providers', settingsRead, async (request, reply) => {
    try {
      const providers = await getAvailableProviders(request.user!.orgId);
      return isPat(request) ? providers.map(({ id, name, hasKey }) => ({ id, name, hasKey })) : providers;
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to fetch providers');
    }
  });

  app.put('/api/v1/ai/providers/:id', settingsWrite, async (request, reply) => {
    try {
      const orgId = request.user!.orgId;
      const { id } = request.params as { id: string };
      const body = bodyOf(request);
      inputFields(body, { apiKey: (v) => v === null || isText(v, 4096), baseUrl: (v) => v === null || isText(v, 2048) });
      await updateProviderConnection(orgId, id, body);
      invalidateModelCache(orgId, id);
      return { ok: true };
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to update provider');
    }
  });

  app.get('/api/v1/ai/providers/:id/models', settingsRead, async (request, reply) => {
    const orgId = request.user!.orgId;
    const { id } = request.params as { id: string };
    if (!isValidProvider(id)) return sendHandledError(reply, new AiError('AI_PROVIDER_INVALID'), 'Failed to list models');
    try {
      const { apiKey, baseUrl } = await resolveProviderConnection(orgId, id);
      if (!apiKey) {
        const err = new AiError('AI_PROVIDER_UNCONFIGURED');
        return { models: [], error: err.message, code: err.code };
      }
      return { models: await listProviderModels(id, baseUrl, apiKey, orgId) };
    } catch {
      const err = new AiError('AI_PROVIDER_UNAVAILABLE');
      logger.warn('[ai] Provider model discovery failed');
      // Web allows manual entry on discovery failure.
      return { models: [], error: err.message, code: err.code };
    }
  });

  app.get('/api/v1/ai/config', async (request, reply) => {
    try {
      const access = await authorizeAiStatus(request, reply);
      if (!access) return;
      const orgId = request.user!.orgId;
      const config = await getAiConfig(orgId);
      if (access === 'settings') return { ...config, availableProviders: await getAvailableProviders(orgId) };
      return configStatus(config);
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to fetch AI config');
    }
  });

  app.put('/api/v1/ai/config', settingsWrite, async (request, reply) => {
    try {
      const body = bodyOf(request);
      inputFields(body, {
        provider: isValidProvider,
        model: (v) => typeof v === 'string' && /^[\w./:@+-]{1,200}$/.test(v),
        maxDaily: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2_147_483_647,
        enabled: (v) => typeof v === 'boolean',
      });
      const updated = await updateAiConfig(request.user!.orgId, body);
      return isPat(request) ? configStatus(updated) : updated;
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to update AI config');
    }
  });

  app.get('/api/v1/ai/usage', { preHandler: requireGrant('ai_usage', 'access') }, async (request, reply) => {
    try {
      return await getAiUsage(request.user!.orgId);
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to fetch AI usage');
    }
  });

  app.post('/api/v1/ai/suggest', conversationRead, async (request, reply) => {
    try {
      const { conversationId, messageId } = bodyOf(request);
      return await sendConversationOutput(request, reply, 'reply_draft', conversationId, messageId);
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to generate AI suggestion');
    }
  });

  app.post('/api/v1/ai/summarize/:id', conversationRead, async (request, reply) => {
    try {
      return await sendConversationOutput(request, reply, 'summary', (request.params as { id: string }).id);
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to summarize conversation');
    }
  });

  app.post('/api/v1/ai/sentiment/:id', conversationRead, async (request, reply) => {
    try {
      return await sendConversationOutput(request, reply, 'sentiment', (request.params as { id: string }).id);
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to analyze sentiment');
    }
  });

  // ── POST /ai/sales-handoff-message ─ Template tin nội bộ sale-to-sale. 2026-05-22 v2 ─
  // Dùng cho widget "Đồng đội cùng chăm KH" tab CRM (chat cột 4).
  // Body: {
  //   contactId: string,
  //   targetUserId: string (sale nhận tin — User.id),
  //   targetZaloAccountId?: string (optional, để lấy Friend per-pair activity)
  // }
  // Response: {
  //   content: string,                       // tin nhắn theo template anh đã chốt
  //   source: 'template',
  //   targetZaloUid: string | null,          // UID nick Zalo của sale target → mở zalo.me/{uid}
  //   targetZaloAccountName: string | null   // tên nick (FE hiển thị)
  // }
  app.post('/api/v1/ai/sales-handoff-message', { preHandler: requireGrant('contact', 'access') }, async (request, reply) => {
    try {
      const user = request.user!;
      const pat = isPat(request);
      const { contactId, targetUserId, targetZaloAccountId } = bodyOf(request);
      if (!isId(contactId) || !isId(targetUserId) || targetZaloAccountId !== undefined && !isId(targetZaloAccountId)) {
        throw new AiError('AI_INPUT_INVALID');
      }
      if (!pat && !(await assertContactVisible(contactAccessArgs(user, contactId)))) throw new AiError('AI_SOURCE_NOT_FOUND');
      const visibleContactIds = pat ? (await getContactScope(user.id, user.orgId, user.role)).accessibleContactIds : null;
      const contactWhere: Prisma.ContactWhereInput = {
        orgId: user.orgId, mergedInto: null, AND: patCrmContactPrivacyWhere(request),
        ...(visibleContactIds && { id: { in: visibleContactIds } }),
      };
      const contact = await prisma.contact.findFirst({
        where: { id: contactId, AND: contactWhere },
        select: {
          id: true, parentContactId: true, fullName: true, crmName: true, phone: true,
          engagementPattern: true, status: true, priorityScore: true, leadScore: true,
          nextAppointment: true, statusRef: { select: { name: true } },
        },
      });
      if (!contact) throw new AiError('AI_SOURCE_NOT_FOUND');
      const toUser = await prisma.user.findFirst({ where: { id: targetUserId, orgId: user.orgId, isActive: true }, select: { id: true, fullName: true } });
      if (!toUser) throw new AiError('AI_SOURCE_NOT_FOUND');

      const scope = await getZaloScope(user.id, user.orgId, user.role);
      const availableIds = pat
        ? scope.accessibleIds.filter(id => request.mcpPatNickScope?.includes(id))
        : scope.displayableIds;
      if (targetZaloAccountId && !availableIds.includes(targetZaloAccountId)) {
        return reply.status(403).send({ error: 'Không có quyền truy cập tài khoản Zalo này', code: 'AI_SOURCE_FORBIDDEN' });
      }
      const rootId = contact.parentContactId || contact.id;
      const targetActivity = await prisma.friend.findFirst({
        where: {
          orgId: user.orgId,
          zaloAccountId: targetZaloAccountId ?? { in: availableIds },
          ...(pat && { removedAt: null }),
          contact: { AND: contactWhere, OR: [{ id: rootId }, { parentContactId: rootId }] },
          zaloAccount: { orgId: user.orgId, ownerUserId: targetUserId, ...DISPLAYABLE_NICK_WHERE,
            AND: patCrmNickWhere(request) },
        },
        select: {
          lastInboundAt: true, lastOutboundAt: true, lastInteractionAt: true, totalInbound: true, totalOutbound: true,
          leadScore: true, statusRef: { select: { name: true } },
          zaloAccount: { select: { privacyMode: true, ownerUserId: true, zaloUid: true, displayName: true } },
        },
        orderBy: { lastInteractionAt: 'desc' },
      });
      if (!targetActivity || targetActivity.zaloAccount.ownerUserId !== targetUserId) throw new AiError('AI_SOURCE_NOT_FOUND');
      const privacy = await buildPrivacyContext(request);
      if (!canSeeConversationContent(targetActivity, privacy)) return privacyDenied(reply);

      const canReadAppointment = !pat || await userHasGrant(user.id, 'appointment', 'access', { orgId: user.orgId });
      const [upcomingAppt, targetZaloNick] = await Promise.all([
        canReadAppointment ? prisma.appointment.findFirst({
          where: { contactId, orgId: user.orgId, appointmentDate: { gte: new Date() }, status: 'scheduled',
            ...(pat && { contact: contactWhere, AND: patCrmAppointmentSourceWhere(request) }) },
          orderBy: { appointmentDate: 'asc' }, select: { appointmentDate: true, location: true },
        }) : null,
        pat ? targetActivity.zaloAccount : prisma.zaloAccount.findFirst({
          where: {
            id: { in: scope.accessibleIds },
            orgId: user.orgId, ownerUserId: targetUserId, zaloUid: { not: null },
            ...(privacy.privacyUnlocked && privacy.viewerUserId === targetUserId ? {} : { privacyMode: { not: 'main' } }),
          },
          orderBy: [{ privacyMode: 'asc' }, { lastConnectedAt: 'desc' }],
          select: { zaloUid: true, displayName: true },
        }),
      ]);

      const displayName = contact.crmName || contact.fullName || 'KH này';

      const result = aiGenerateSalesHandoffMessage({
        orgId: user.orgId,
        fromSaleName: '',  // không dùng trong template mới
        toSaleName: toUser.fullName || 'anh/chị',
        contact: {
          displayName,
          phone: contact.phone,
          statusLabel: pat ? targetActivity.statusRef?.name : contact.statusRef?.name || contact.status,
          priorityScore: pat ? null : contact.priorityScore,
          leadScore: pat ? targetActivity.leadScore : contact.leadScore,
          engagementPattern: pat ? null : contact.engagementPattern,
          nextAppointmentAt: upcomingAppt?.appointmentDate ?? (pat ? null : contact.nextAppointment),
          nextAppointmentLocation: upcomingAppt?.location || null,
        },
        targetActivity,
      });

      return {
        content: result.content,
        source: result.source,
        targetZaloUid: targetZaloNick?.zaloUid || null,
        targetZaloAccountName: targetZaloNick?.displayName || null,
      };
    } catch (err) {
      return sendHandledError(reply, err, 'Không soạn được tin phối hợp');
    }
  });

  // ── POST /ai/format-rich ─ AI auto-format text → Zalo styles. 2026-05-21 ─
  // Body: { text: string }  → Response: { text, styles[], source: 'ai'|'fallback' }
  // source='fallback' khi AI tắt, hết quota, hoặc parse fail — FE gửi tin plain.
  app.post('/api/v1/ai/format-rich', conversationRead, async (request, reply) => {
    try {
      const { text } = bodyOf(request);
      if (typeof text !== 'string' || !text.trim()) return reply.status(400).send({ error: 'text is required' });
      if (!isText(text, 3000)) return reply.status(400).send({ error: 'Đoạn text quá dài (tối đa 3000 ký tự)' });
      return await aiFormatRichText({ orgId: request.user!.orgId, rawText: text });
    } catch (err) {
      return sendHandledError(reply, err, 'Không format được tin bằng AI');
    }
  });

  // ── M53 2026-05-30 — AI Trợ Lý Virtual Chat ──────────────────────────────

  // GET /ai/assistant-config — load prompt template + toggle + skip regex
  app.get('/api/v1/ai/assistant-config', settingsRead, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const cfg = await getAiConfig(request.user!.orgId);
      return {
        aiAssistantEnabled: cfg.aiAssistantEnabled,
        aiAssistantPromptTemplate: cfg.aiAssistantPromptTemplate ?? DEFAULT_VIRTUAL_CHAT_PROMPT,
        aiAssistantSkipNoisePattern: cfg.aiAssistantSkipNoisePattern,
        defaultPrompt: DEFAULT_VIRTUAL_CHAT_PROMPT,
        provider: cfg.provider,
        model: cfg.model,
        maxDaily: cfg.maxDaily,
        enabled: cfg.enabled,
      };
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to load AI assistant config');
    }
  });

  app.put('/api/v1/ai/assistant-config', settingsWrite, async (request, reply) => {
    try {
      const body = bodyOf(request);
      inputFields(body, {
        aiAssistantEnabled: (v) => typeof v === 'boolean',
        aiAssistantPromptTemplate: (v) => v === null || isText(v, 20_000),
        aiAssistantSkipNoisePattern: (v) => isText(v, 500),
      });
      if (typeof body.aiAssistantSkipNoisePattern === 'string') {
        try {
          new RegExp(body.aiAssistantSkipNoisePattern);
        } catch {
          return reply.status(400).send({ error: 'Regex không hợp lệ', code: 'AI_INPUT_INVALID' });
        }
      }
      const updated = await updateAiAssistantConfig(request.user!.orgId, body);
      return { ok: true, aiAssistantEnabled: updated.aiAssistantEnabled };
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to update AI assistant config');
    }
  });

  // PATCH /contacts/:contactId/apply-ai-suggestion — sale apply field từ AiSuggestionCard
  // Body: { messageId, acceptedFields: [{field, value}], rejectedFields?: string[] }
  app.patch(
    '/api/v1/contacts/:contactId/apply-ai-suggestion',
    { preHandler: [requireGrant('ai', 'access'), requireGrant('contact', 'edit'), requireGrant('conversation', 'access')] },
    async (request, reply) => {
      try {
        const user = request.user!;
        const { contactId } = request.params as { contactId: string };
        const { messageId, acceptedFields, rejectedFields } = bodyOf(request);
        if (!isId(contactId) || !isId(messageId) || !Array.isArray(acceptedFields) || !acceptedFields.length || acceptedFields.length > 25 ||
            rejectedFields !== undefined && (!Array.isArray(rejectedFields) || rejectedFields.length > 25 || rejectedFields.some((v) => !isId(v)))) {
          throw new AiError('AI_INPUT_INVALID');
        }
        const writeScope = { ...contactWriteWhere(contactAccessArgs(user, contactId)), mergedInto: null };
        const contact = await prisma.contact.findFirst({
          where: writeScope,
          select: { id: true, metadata: true, notes: true },
        });
        if (!contact) throw new AiError('AI_SOURCE_NOT_FOUND');
        const message = await prisma.message.findFirst({
          where: {
            id: messageId, senderType: 'ai_assistant', isDeleted: false,
            conversation: { orgId: user.orgId, contactId, deletedAt: null, ...patNickWhere(request),
              zaloAccount: { ...DISPLAYABLE_NICK_WHERE, orgId: user.orgId } },
          },
          select: { metadata: true, senderType: true, conversation: { select: {
            contactId: true, zaloAccountId: true, zaloAccount: { select: { privacyMode: true, ownerUserId: true } },
          } } },
        });
        if (!message || message.senderType !== 'ai_assistant' || message.conversation.contactId !== contactId) throw new AiError('AI_SOURCE_NOT_FOUND');
        if (!(await assertSourceAccess(request, reply, message.conversation))) return;
        const values = getAppliedSuggestionValues(message.metadata);
        if (!values) throw new AiError('AI_SOURCE_NOT_FOUND');
        const requested = validateAcceptedFields(acceptedFields, values);
        if (isPat(request) && requested.some(({ field }) => field === 'tags')) {
          return reply.status(403).send({ error: 'Áp dụng nhãn từ gợi ý AI trong CRM.', code: 'MCP_APPROVAL_OPERATION_BLOCKED' });
        }

        // M55.3 2026-05-30: Mở rộng whitelist — thêm tags + propertyNeed (lưu vào
        // metadata.propertyNeed vì Contact schema chưa có cột riêng). Special handling:
        // - tags: MERGE với tags hiện tại (không overwrite, dedup)
        // - propertyNeed: serialize vào Contact.metadata.propertyNeed + tóm tắt vào notes
        const update: Record<string, unknown> = {};
        const tagNames = new Set<string>();
        const acceptedLog: Array<{ field: string; value: unknown }> = [];

        for (const item of requested) {
          if (scalarSuggestionFields.has(item.field)) {
            update[item.field] = item.value;
            acceptedLog.push(item);
          } else if (item.field === 'tags' && Array.isArray(item.value)) {
            for (const tagName of item.value) {
              if (typeof tagName === 'string' && tagName.trim()) tagNames.add(tagName.trim());
            }
            acceptedLog.push(item);
          } else if (item.field === 'propertyNeed' && item.value && typeof item.value === 'object') {
            // Lưu vào metadata.propertyNeed — merge với existing metadata
            const existingMeta = (contact.metadata && typeof contact.metadata === 'object')
              ? contact.metadata as Record<string, unknown>
              : {};
            update.metadata = { ...existingMeta, propertyNeed: item.value };
            // Bonus: append tóm tắt vào notes để sale đọc nhanh
            const pn = item.value as {
              type?: string;
              budgetMin?: number;
              budgetMax?: number;
              purpose?: string;
              area?: string;
              decisionTimeline?: string;
            };
            const parts: string[] = [];
            if (pn.type) parts.push(pn.type);
            if (pn.budgetMin || pn.budgetMax) {
              parts.push(pn.budgetMax ? `${pn.budgetMin || '?'}-${pn.budgetMax} tỷ` : `${pn.budgetMin} tỷ`);
            }
            if (pn.purpose) parts.push(pn.purpose);
            if (pn.area) parts.push(`tại ${pn.area}`);
            if (pn.decisionTimeline) parts.push(`quyết định ${pn.decisionTimeline}`);
            if (parts.length > 0) {
              const summary = `[AI ${new Date().toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}] Nhu cầu BĐS: ${parts.join(' · ')}`;
              const oldNotes = (contact.notes || '').trim();
              update.notes = oldNotes ? `${oldNotes}\n\n${summary}` : summary;
            }
            acceptedLog.push(item);
          }
        }

        const { addCrmTag, retryOnUniqueViolation } = await import('../tags/tag-service.js');
        const added = await retryOnUniqueViolation(() => tenantTransaction(async tx => {
          await tx.contact.update({ where: writeScope, data: update as Prisma.ContactUpdateInput });

          const tagIds: string[] = [];
          for (const tagName of tagNames) {
            const { tag } = await addCrmTag({ contactId, tagName, source: 'ai_suggest', addedBy: user.id, autoCreate: true }, tx);
            tagIds.push(tag.id);
          }

          await tx.aiSuggestionApplied.create({
            data: {
              orgId: user.orgId,
              contactId,
              messageId,
              userId: user.id,
              acceptedFields: acceptedLog,
              rejectedFields: (rejectedFields as string[] | undefined) ?? [],
            },
          });

          await tx.activityLog.create({
            data: {
              orgId: user.orgId,
              userId: user.id,
              actorType: 'user',
              botName: null,
              category: 'customer_info',
              action: 'ai_suggestion_applied',
              entityType: 'contact',
              entityId: contactId,
              details: { acceptedFields: acceptedLog, messageId },
            },
          });

          return tagIds;
        }), 'apply AI suggestion');
        const { onTagAdded } = await import('../../shared/ee-registry/automation.js');
        for (const tagId of added) {
          void onTagAdded({ orgId: user.orgId, contactId, tagKind: 'crmTag', tagId })
            .catch(err => logger.warn('[ai-routes] tag automation failed:', err));
        }
        return { ok: true, applied: Object.keys(update) };
      } catch (err) {
        return sendHandledError(reply, err, 'Failed to apply suggestion');
      }
    },
  );
}
