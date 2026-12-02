/**
 * list-models.ts — Lấy DANH SÁCH MODEL trực tiếp từ API của từng provider.
 * Trả về [{title, value}]. Có cache in-memory theo orgId:provider (TTL 5 phút)
 * để tránh gọi mạng mỗi lần mở dialog. Ném lỗi khi provider không trả được
 * (route sẽ bắt và trả {models:[],error} cho UI fallback gõ tay).
 */
import { createHash } from 'node:crypto';
import { logger } from '../../../shared/utils/logger.js';
import { AiError } from '../ai-errors.js';
import { providerFetch } from './provider-http.js';
import { getProviderConfig, trustedProviderBaseUrl } from '../provider-registry.js';

export type ProviderModel = { title: string; value: string };

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number; fingerprint: string; models: ProviderModel[] }>();

async function fetchJson(provider: string, baseUrl: string, path: string, headers: Record<string, string>): Promise<unknown> {
  const trustedBaseUrl = trustedProviderBaseUrl(baseUrl, getProviderConfig(provider)?.baseUrl);
  const res = await providerFetch(baseUrl + path, { headers, signal: AbortSignal.timeout(15_000) }, trustedBaseUrl);
  if (!res.ok) throw new AiError('AI_PROVIDER_UNAVAILABLE');
  return res.json();
}

function toModels(ids: string[]): ProviderModel[] {
  return Array.from(new Set(ids))
    .filter((id) => typeof id === 'string' && /^[\w./:@+-]{1,200}$/.test(id))
    .sort()
    .map((id) => ({ title: id, value: id }));
}

async function listOpenaiCompat(provider: string, baseUrl: string, apiKey: string, path: string): Promise<ProviderModel[]> {
  const data = (await fetchJson(provider, baseUrl, path, { authorization: `Bearer ${apiKey}` })) as {
    data?: Array<{ id?: string }>;
  };
  return toModels((data.data ?? []).map((m) => m.id || ''));
}

async function listAnthropic(baseUrl: string, apiKey: string): Promise<ProviderModel[]> {
  const data = (await fetchJson('anthropic', baseUrl, '/v1/models', {
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  })) as { data?: Array<{ id?: string }> };
  return toModels((data.data ?? []).map((m) => m.id || ''));
}

async function listGemini(baseUrl: string, apiKey: string): Promise<ProviderModel[]> {
  const data = (await fetchJson(
    'gemini', baseUrl, '/v1beta/models',
    { 'x-goog-api-key': apiKey },
  )) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
  const ids = (data.models ?? [])
    .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => (m.name || '').replace(/^models\//, ''));
  return toModels(ids);
}

/**
 * Liệt kê model cho provider. baseUrl/apiKey đã resolve per-org trước khi gọi.
 */
export async function listProviderModels(
  provider: string,
  baseUrl: string,
  apiKey: string,
  orgId: string,
): Promise<ProviderModel[]> {
  const cacheKey = `${orgId}:${provider}`;
  if (!apiKey) throw new AiError('AI_PROVIDER_UNCONFIGURED');
  const fingerprint = createHash('sha256').update(baseUrl).update('\0').update(apiKey).digest('hex');
  const hit = cache.get(cacheKey);
  if (hit?.fingerprint === fingerprint && Date.now() - hit.at < CACHE_TTL_MS) return hit.models;

  let models: ProviderModel[];
  switch (provider) {
    case 'openai':
    case 'kimi':
      models = await listOpenaiCompat(provider, baseUrl, apiKey, '/v1/models');
      break;
    case 'qwen':
      models = await listOpenaiCompat(provider, baseUrl, apiKey, '/compatible-mode/v1/models');
      break;
    case 'anthropic':
      models = await listAnthropic(baseUrl, apiKey);
      break;
    case 'gemini':
      models = await listGemini(baseUrl, apiKey);
      break;
    default:
      throw new AiError('AI_PROVIDER_INVALID');
  }

  models = models.filter((model) => !model.value.includes(apiKey));
  cache.set(cacheKey, { at: Date.now(), fingerprint, models });
  logger.info('[ai-list-models] provider=%s org=%s count=%d', provider, orgId, models.length);
  return models;
}

/** Xoá cache khi key/baseUrl thay đổi (route gọi sau khi PUT) */
export function invalidateModelCache(orgId: string, provider: string): void {
  cache.delete(`${orgId}:${provider}`);
}
