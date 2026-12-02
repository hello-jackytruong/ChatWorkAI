import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { DISPLAYABLE_NICK_WHERE, getZaloScope } from '../zalo/zalo-scope.js';
import { hasZaloAccess } from '../zalo/zalo-access-middleware.js';
import { assertContactVisible, assertContactEditable } from '../contacts/contact-scope.js';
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
import { prisma } from '../../shared/database/prisma-client.js';

type Nick = { privacyMode: string; ownerUserId: string };
const settingsRead = { preHandler: requireGrant('settings', 'access') };
const settingsWrite = { preHandler: requireGrant('settings', 'edit') };
const conversationRead = { preHandler: requireGrant('conversation', 'access') };

async function authorizeAiStatus(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.id;
  if (!userId) {
    reply.status(401).send({ error: 'Unauthorized' });
    return null;
  }
  const mcp = request.headers['x-zalocrm-mcp-credential'] !== undefined || request.headers['x-zalocrm-mcp-client'] === 'stdio';
  if (await userHasGrant(userId, 'settings', 'access')) return mcp ? 'status' : 'settings';
  if (!mcp && await userHasGrant(userId, 'conversation', 'access')) return 'status';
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
  if (!scope.displayableIds.includes(zaloAccountId) || !(await hasZaloAccess({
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
    where: { id: conversationId, orgId, deletedAt: null, zaloAccount: { ...DISPLAYABLE_NICK_WHERE, orgId } },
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
      return await getAvailableProviders(request.user!.orgId);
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
      const { provider, model, maxDaily, enabled } = config;
      return { provider, model, maxDaily, enabled };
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
      return await updateAiConfig(request.user!.orgId, body);
    } catch (err) {
      return sendHandledError(reply, err, 'Failed to update AI config');
    }
  });

  app.get('/api/v1/ai/usage', async (request, reply) => {
    try {
      if (!(await authorizeAiStatus(request, reply))) return;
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
      const { contactId, targetUserId, targetZaloAccountId } = bodyOf(request);
      if (!isId(contactId) || !isId(targetUserId) || targetZaloAccountId !== undefined && !isId(targetZaloAccountId)) {
        throw new AiError('AI_INPUT_INVALID');
      }
      if (!(await assertContactVisible(contactAccessArgs(user, contactId)))) throw new AiError('AI_SOURCE_NOT_FOUND');
      const contact = await prisma.contact.findFirst({
        where: { id: contactId, orgId: user.orgId, mergedInto: null },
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
      if (targetZaloAccountId && !scope.displayableIds.includes(targetZaloAccountId)) {
        return reply.status(403).send({ error: 'Không có quyền truy cập tài khoản Zalo này', code: 'AI_SOURCE_FORBIDDEN' });
      }
      const rootId = contact.parentContactId || contact.id;
      const targetActivity = await prisma.friend.findFirst({
        where: {
          orgId: user.orgId,
          zaloAccountId: targetZaloAccountId ?? { in: scope.displayableIds },
          contact: { orgId: user.orgId, mergedInto: null, OR: [{ id: rootId }, { parentContactId: rootId }] },
          zaloAccount: { orgId: user.orgId, ownerUserId: targetUserId, ...DISPLAYABLE_NICK_WHERE },
        },
        select: {
          lastInboundAt: true, lastOutboundAt: true, lastInteractionAt: true, totalInbound: true, totalOutbound: true,
          zaloAccount: { select: { privacyMode: true, ownerUserId: true } },
        },
        orderBy: { lastInteractionAt: 'desc' },
      });
      if (!targetActivity || targetActivity.zaloAccount.ownerUserId !== targetUserId) throw new AiError('AI_SOURCE_NOT_FOUND');
      const privacy = await buildPrivacyContext(request);
      if (!canSeeConversationContent(targetActivity, privacy)) return privacyDenied(reply);

      const [upcomingAppt, targetZaloNick] = await Promise.all([
        prisma.appointment.findFirst({
          where: { contactId, orgId: user.orgId, appointmentDate: { gte: new Date() }, status: 'scheduled' },
          orderBy: { appointmentDate: 'asc' }, select: { appointmentDate: true, location: true },
        }),
        prisma.zaloAccount.findFirst({
          where: {
            id: { in: scope.accessibleIds }, orgId: user.orgId, ownerUserId: targetUserId, zaloUid: { not: null },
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
          statusLabel: contact.statusRef?.name || contact.status,
          priorityScore: contact.priorityScore,
          leadScore: contact.leadScore,
          engagementPattern: contact.engagementPattern,
          nextAppointmentAt: upcomingAppt?.appointmentDate || contact.nextAppointment || null,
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
    { preHandler: [requireGrant('contact', 'edit'), requireGrant('conversation', 'access')] },
    async (request, reply) => {
      try {
        const user = request.user!;
        const { contactId } = request.params as { contactId: string };
        const { messageId, acceptedFields, rejectedFields } = bodyOf(request);
        if (!isId(contactId) || !isId(messageId) || !Array.isArray(acceptedFields) || !acceptedFields.length || acceptedFields.length > 25 ||
            rejectedFields !== undefined && (!Array.isArray(rejectedFields) || rejectedFields.length > 25 || rejectedFields.some((v) => !isId(v)))) {
          throw new AiError('AI_INPUT_INVALID');
        }
        const contact = await prisma.contact.findFirst({
          where: { id: contactId, orgId: user.orgId, mergedInto: null },
          select: { id: true, metadata: true, notes: true },
        });
        if (!contact) throw new AiError('AI_SOURCE_NOT_FOUND');
        try {
          await assertContactEditable(contactAccessArgs(user, contactId));
        } catch (err) {
          if (err && typeof err === 'object' && 'statusCode' in err && err.statusCode === 403) {
            return reply.status(403).send({ error: 'KH này không thuộc danh sách chăm của bạn', code: 'CONTACT_EDIT_FORBIDDEN' });
          }
          throw err;
        }
        const message = await prisma.message.findFirst({
          where: {
            id: messageId, senderType: 'ai_assistant', isDeleted: false,
            conversation: { orgId: user.orgId, contactId, deletedAt: null, zaloAccount: { ...DISPLAYABLE_NICK_WHERE, orgId: user.orgId } },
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

        // M55.3 2026-05-30: Mở rộng whitelist — thêm tags + propertyNeed (lưu vào
        // metadata.propertyNeed vì Contact schema chưa có cột riêng). Special handling:
        // - tags: MERGE với tags hiện tại (không overwrite, dedup)
        // - propertyNeed: serialize vào Contact.metadata.propertyNeed + tóm tắt vào notes
        const update: Record<string, unknown> = {};
        const acceptedLog: Array<{ field: string; value: unknown }> = [];

        for (const item of requested) {
          if (scalarSuggestionFields.has(item.field)) {
            update[item.field] = item.value;
            acceptedLog.push(item);
          } else if (item.field === 'tags' && Array.isArray(item.value)) {
            // M57 Wave 3 /plan-eng-review: route qua tag-service (source=ai_suggest).
            // tag-service dual-write Contact.tags + ContactTag junction trong $transaction.
            // KHÔNG còn set update.tags ở đây.
            const newTags = (item.value as unknown[]).filter((t): t is string => typeof t === 'string');
            const { addCrmTag } = await import('../tags/tag-service.js');
            for (const tagName of newTags) {
              try {
                const res = await addCrmTag({
                  contactId,
                  tagName,
                  source: 'ai_suggest',
                  addedBy: user.id,
                  autoCreate: true,
                });
                // CareSession 2026-06-07: gắn CRM tag (AI) → đóng phiên nếu ∈ closeConditions.
                if (res?.tag?.id) {
                  const { onTagAdded } = await import('../../shared/ee-registry/automation.js');
                  await onTagAdded({ orgId: user.orgId, contactId, tagKind: 'crmTag', tagId: res.tag.id });
                }
              } catch {
                logger.warn('[ai] Could not apply suggested tag');
              }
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

        if (Object.keys(update).length > 0) {
          await prisma.contact.update({ where: { id: contactId }, data: update });
        }

        // Audit log
        await prisma.aiSuggestionApplied.create({
          data: {
            orgId: user.orgId,
            contactId,
            messageId,
            userId: user.id,
            acceptedFields: acceptedLog,
            rejectedFields: rejectedFields ?? [],
          },
        });

        // ActivityLog
        await prisma.activityLog.create({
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

        return { ok: true, applied: Object.keys(update) };
      } catch (err) {
        return sendHandledError(reply, err, 'Failed to apply suggestion');
      }
    },
  );
}
