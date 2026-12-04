import {
  getAvailableProviders,
  resolveProviderConnection,
  resolveProviderApiKey,
} from '../../ai/provider-registry.js';
import { listProviderModels } from '../../ai/providers/list-models.js';
import { lunaModel } from '../../ai/providers/openai-compat.js';
import { check } from './db.js';

import { builtinToolCatalog } from '../engine/tools.js';

export const supportedTools = builtinToolCatalog().map(tool => tool.id);
const textModels = ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o', 'gpt-4o-mini'];
const reasoningModels = ['o3', 'o3-mini', 'o4-mini'];
// Each legacy adapter exposes text generation. Filter out non-chat model families.
const families: Record<string, RegExp> = {
  gemini: /^gemini-(?!.*(?:image|tts|audio|embedding|live)).*(?:pro|flash)/i,
  anthropic: /^claude-/,
  qwen: /^qwen(?!.*(embed|rerank|image|audio|vl|tts))/i,
  kimi: /^(moonshot-|kimi-)/,
};

async function options(orgId: string, provider: string, hasKey: boolean, discoverLuna = true) {
  if (provider === 'openai') {
    const reasoning = [...reasoningModels];
    if (hasKey && discoverLuna) {
      const { baseUrl: url, apiKey: key } = await resolveProviderConnection(orgId, provider);
      const models = await listProviderModels(provider, url, key, orgId).catch(() => []);
      if (models.some((m) => m.value === lunaModel)) reasoning.push(lunaModel);
    }
    return [
      ...textModels.map((id) => ({ id, reasoning: ['default'], tools: supportedTools })),
      ...reasoning.map((id) => ({
        id,
        reasoning: ['default', 'low', 'medium', 'high'],
        tools: supportedTools,
      })),
    ];
  }
  if (!hasKey) return [];
  const { baseUrl: url, apiKey: key } = await resolveProviderConnection(orgId, provider);
  const models = await listProviderModels(provider, url, key, orgId);
  return models
    .filter((m) => families[provider]?.test(m.value))
    .map((m) => ({ id: m.value, reasoning: ['default'], tools: [] as string[] }));
}
export async function capabilities(orgId: string) {
  return {
    providers: await Promise.all(
      (await getAvailableProviders(orgId)).map(async ({ id, name, hasKey }) => ({
        id,
        name,
        hasKey,
        models: await options(orgId, id, hasKey).catch(() => []),
      })),
    ),
  };
}
export async function validateCapability(
  orgId: string,
  config: { provider: string; model: string; reasoning: string; toolAllowlist: string[]; customerProfiles?: boolean },
  pinned = false,
) {
  const { apiKey: key } = await resolveProviderConnection(orgId, config.provider);
  check(key, 'Chưa cấu hình API key cho nhà cung cấp.');
  check(!config.customerProfiles || config.provider === 'openai', 'Công cụ hồ sơ cần model hỗ trợ gọi công cụ.');
  // A published revision already verified membership in this tenant's provider model list.
  // Recheck credentials and the adapter's supported protocol without another network call during a turn.
  if (pinned && config.provider !== 'openai') {
    check(
      families[config.provider]?.test(config.model) &&
        config.reasoning === 'default' &&
        !config.toolAllowlist.length,
      'Phiên bản trợ lý không tương thích với nhà cung cấp.',
    );
    return;
  }
  if (pinned && config.provider === 'openai' && config.model === lunaModel) {
    check(
      ['default', 'low', 'medium', 'high'].includes(config.reasoning) &&
        config.toolAllowlist.every((t) => supportedTools.includes(t)),
      'Cấu hình model không tương thích.',
    );
    return;
  }
  const models = await options(orgId, config.provider, true, config.model === lunaModel).catch(() => []);
  const model = models.find((m) => m.id === config.model);
  check(
    model &&
      model.reasoning.includes(config.reasoning) &&
      (!config.customerProfiles || model.tools.length > 0) &&
      config.toolAllowlist.every((t) => model.tools.includes(t)),
    'Nhà cung cấp hoặc model không hỗ trợ mức suy luận/công cụ này.',
  );
}
