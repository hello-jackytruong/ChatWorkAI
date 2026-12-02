import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, segment, tool, type CrmClient } from './client.ts';

const provider = z.enum(['anthropic', 'gemini', 'openai', 'qwen', 'kimi']);
const model = z.string().trim().regex(/^[\w./:@+-]{1,200}$/);
const readSettings = 'crm:admin';
const providerSettingsPage = '/settings/dev/api';
const scalarField = z.enum(['fullName', 'gender', 'occupation', 'incomeRange', 'province', 'district', 'ward', 'source']);
const acceptedField = z.discriminatedUnion('field', [
  z.object({ field: scalarField, value: z.string().min(1).max(300) }),
  z.object({ field: z.literal('birthYear'), value: z.number().int().min(1).max(9999) }),
  z.object({ field: z.literal('tags'), value: z.array(z.string().max(50)).max(10) }),
  z.object({ field: z.literal('propertyNeed'), value: z.object({
    type: z.string().max(200).optional(), budgetMin: z.number().nonnegative().optional(), budgetMax: z.number().nonnegative().optional(),
    purpose: z.string().max(200).optional(), area: z.string().max(200).optional(), decisionTimeline: z.string().max(200).optional(),
  }) }),
]);
const modelsResult = z.object({
  models: z.array(z.object({ title: z.string(), value: z.string() })),
  code: z.enum(['AI_PROVIDER_UNCONFIGURED', 'AI_PROVIDER_UNAVAILABLE']).optional(),
});
const configResult = z.object({
  provider: z.string(), model: z.string(), maxDaily: z.number(), enabled: z.boolean(),
});
const assistantResult = configResult.extend({
  aiAssistantEnabled: z.boolean(), aiAssistantPromptTemplate: z.string(),
  aiAssistantSkipNoisePattern: z.string(), defaultPrompt: z.string(),
});
const usageResult = z.object({
  usedToday: z.number(), maxDaily: z.number(), remaining: z.number(), enabled: z.boolean(),
});
const providerResults = z.array(z.object({ id: provider, name: z.string(), hasKey: z.boolean() }));

function project<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error('CRM returned an unexpected AI settings response.');
  return result.data;
}

function requireChanges(input: Record<string, unknown>) {
  if (!Object.keys(input).length) throw new Error('Provide at least one supported AI setting. Manage credentials and endpoints in CRM Settings.');
}

export function registerInternalAiTools(server: McpServer, crm: CrmClient) {
  tool(server, 'list_ai_providers', 'List AI Chat providers and credential configuration status. Open CRM Settings → Dev/API to enter or clear a key or change an endpoint.', {}, async () => {
    const results = project(providerResults, await crm('/ai/providers'));
    return { providers: results.map(({ id, name, hasKey }) => ({ id, name, configured: hasKey })), settingsPage: providerSettingsPage };
  }, true, false, readSettings);

  tool(server, 'list_ai_provider_models', 'Check a configured AI Chat provider connection and list models available to this organization.', { provider }, async ({ provider }) =>
    project(modelsResult, await crm(`/ai/providers/${segment(provider)}/models`)), true, false, readSettings);

  tool(server, 'get_ai_config', 'Read the active internal AI Chat provider, model, enabled status and daily quota.', {}, async () =>
    project(configResult, await crm('/ai/config')), true, false, readSettings);

  tool(server, 'update_ai_config', 'Change the active internal AI Chat provider/model, enabled status or daily quota. Supply a model when selecting a different provider. Use CRM Settings for keys and endpoints.', {
    provider: provider.optional(), model: model.optional(), maxDaily: z.number().int().min(1).max(2_147_483_647).optional(), enabled: z.boolean().optional(),
  }, async (body) => {
    requireChanges(body);
    return project(configResult, await crm('/ai/config', { method: 'PUT', body }));
  }, false, false, readSettings);

  tool(server, 'get_ai_usage', 'Read current AI Chat usage and remaining daily quota.', {}, async () =>
    project(usageResult, await crm('/ai/usage')), true, false, readSettings);

  tool(server, 'get_ai_assistant_config', 'Read the internal virtual chat assistant configuration, prompt and noise filter.', {}, async () =>
    project(assistantResult, await crm('/ai/assistant-config')), true, false, readSettings);

  tool(server, 'update_ai_assistant_config', 'Change the internal virtual chat assistant toggle, prompt, or noise regex. Omit a field to keep it. Use null to restore the default prompt and an empty regex to disable noise filtering.', {
    aiAssistantEnabled: z.boolean().optional(), aiAssistantPromptTemplate: z.string().max(20_000).nullable().optional(),
    aiAssistantSkipNoisePattern: z.string().max(500).optional(),
  }, async (body) => {
    requireChanges(body);
    return project(z.object({ ok: z.boolean(), aiAssistantEnabled: z.boolean() }), await crm('/ai/assistant-config', { method: 'PUT', body }));
  }, false, false, readSettings);

  tool(server, 'suggest_ai_reply', 'Generate an internal AI reply suggestion for an accessible conversation. Saves the suggestion and uses AI quota.', {
    conversationId: id, messageId: id.optional(),
  }, (body) => crm('/ai/suggest', { method: 'POST', body }), false);

  tool(server, 'summarize_ai_conversation', 'Summarize an accessible CRM conversation with internal AI. Saves the summary and uses AI quota.', {
    conversationId: id,
  }, ({ conversationId }) => crm(`/ai/summarize/${segment(conversationId)}`, { method: 'POST' }), false);

  tool(server, 'analyze_ai_sentiment', 'Analyze sentiment in an accessible CRM conversation with internal AI. Saves the result and uses AI quota.', {
    conversationId: id,
  }, ({ conversationId }) => crm(`/ai/sentiment/${segment(conversationId)}`, { method: 'POST' }), false);

  tool(server, 'draft_ai_sales_handoff', 'Draft a handoff message for a teammate caring for the same CRM contact.', {
    contactId: id, targetUserId: id, targetZaloAccountId: id.optional(),
  }, (body) => crm('/ai/sales-handoff-message', { method: 'POST', body }), false);

  tool(server, 'format_ai_rich_text', 'Suggest Zalo rich-text formatting for a draft. Returns the draft and style ranges and may use AI quota.', {
    text: z.string().max(3000).refine((value) => Boolean(value.trim())),
  }, (body) => crm('/ai/format-rich', { method: 'POST', body }), false);

  tool(server, 'apply_ai_suggestion', 'Apply reviewed fields from an internal AI assistant message to its CRM contact.', {
    contactId: id, messageId: id, acceptedFields: z.array(acceptedField).min(1).max(25),
    rejectedFields: z.array(z.string().min(1).max(100)).max(25).optional(),
  }, ({ contactId, ...body }) => crm(`/contacts/${segment(contactId)}/apply-ai-suggestion`, { method: 'PATCH', body }), false);
}
