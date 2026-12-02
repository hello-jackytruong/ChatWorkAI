import { config } from '../../config/index.js';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { encryptToken, decryptToken } from '../integrations/_shared/token-encryption.util.js';
import { logger } from '../../shared/utils/logger.js';
import { AiError } from './ai-errors.js';
import { validateProviderBaseUrl } from './providers/provider-http.js';

const catalog = {
  anthropic: { name: 'Anthropic', baseUrl: config.anthropicBaseUrl, authToken: config.anthropicAuthToken },
  gemini: { name: 'Gemini', baseUrl: config.geminiBaseUrl, authToken: config.geminiAuthToken },
  openai: {
    name: 'OpenAI',
    get baseUrl() { return config.openaiBaseUrl; },
    get authToken() { return config.openaiAuthToken; },
  },
  qwen: { name: 'Qwen', baseUrl: config.qwenBaseUrl, authToken: config.qwenAuthToken },
  kimi: { name: 'Kimi', baseUrl: config.kimiBaseUrl, authToken: config.kimiAuthToken },
};
export type ProviderId = keyof typeof catalog;

export function isValidProvider(id: unknown): id is ProviderId {
  return typeof id === 'string' && Object.hasOwn(catalog, id);
}

export function getProviderConfig(id: string) {
  return isValidProvider(id) ? { id, ...catalog[id] } : undefined;
}

export function trustedProviderBaseUrl(baseUrl: string, deploymentBaseUrl?: string): string | undefined {
  if (!deploymentBaseUrl) return undefined;
  const deployment = validateProviderBaseUrl(deploymentBaseUrl, deploymentBaseUrl);
  return validateProviderBaseUrl(baseUrl, deployment) === deployment ? deployment : undefined;
}

function validateOrganizationEndpoint(value: string, deploymentBaseUrl: string): string {
  const baseUrl = validateProviderBaseUrl(value, deploymentBaseUrl);
  if (baseUrl !== deploymentBaseUrl) {
    const origin = new URL(baseUrl).origin;
    const allowed = (process.env.AI_CUSTOM_PROVIDER_ORIGINS ?? '').split(',').some(item => item.trim() === origin);
    if (!allowed) throw new AiError('AI_ENDPOINT_INVALID');
  }
  return baseUrl;
}

const keySetting = (provider: string) => `ai_${provider}_api_key`;
const endpointSetting = (provider: string) => `ai_${provider}_base_url`;
type ProviderStore = Pick<Parameters<Parameters<typeof tenantTransaction>[0]>[0], 'appSetting'>;

async function providerRows(db: ProviderStore, orgId: string, provider: string) {
  const keyName = keySetting(provider);
  const endpointName = endpointSetting(provider);
  const settings = await db.appSetting.findMany({ where: { orgId, settingKey: { in: [keyName, endpointName] } } });
  return {
    key: settings.find((row) => row.settingKey === keyName),
    endpoint: settings.find((row) => row.settingKey === endpointName)?.valuePlain,
  };
}

/** Resolve credentials and their destination from one database snapshot. */
export async function resolveProviderConnection(orgId: string, provider: string): Promise<{ baseUrl: string; apiKey: string }> {
  if (!isValidProvider(provider)) throw new AiError('AI_PROVIDER_INVALID');
  const fallback = validateProviderBaseUrl(catalog[provider].baseUrl, catalog[provider].baseUrl);
  const { endpoint, key } = await providerRows(prisma, orgId, provider);
  const baseUrl = endpoint ? validateOrganizationEndpoint(endpoint, fallback) : fallback;
  if (key?.valueEncrypted) {
    // Encrypted rows store only the destination alongside the ciphertext. Old rows have no destination field.
    if (!key.valuePlain || key.valuePlain === baseUrl) {
      try {
        return { baseUrl, apiKey: decryptToken(Buffer.from(key.valueEncrypted).toString('utf8')) };
      } catch {
        logger.warn('[ai-registry] Could not decrypt provider credential');
      }
    }
    return { baseUrl, apiKey: '' };
  }
  if (key?.valuePlain) return { baseUrl, apiKey: key.valuePlain };
  return { baseUrl, apiKey: baseUrl === fallback ? catalog[provider].authToken : '' };
}

export async function resolveProviderApiKey(orgId: string, provider: string): Promise<string> {
  return (await resolveProviderConnection(orgId, provider)).apiKey;
}

type ProviderChanges = { apiKey?: string | null; baseUrl?: string | null };
export async function updateProviderConnection(orgId: string, provider: string, input: ProviderChanges): Promise<void> {
  if (!isValidProvider(provider)) throw new AiError('AI_PROVIDER_INVALID');
  const fallback = validateProviderBaseUrl(catalog[provider].baseUrl, catalog[provider].baseUrl);
  const endpoint = input.baseUrl?.trim() ? validateOrganizationEndpoint(input.baseUrl.trim(), fallback) : null;
  await tenantTransaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'ai-provider/' + orgId + '/' + provider}, 0))`;
    const current = await providerRows(tx, orgId, provider);
    let currentEndpoint: string;
    try {
      currentEndpoint = current.endpoint ? validateProviderBaseUrl(current.endpoint, fallback) : fallback;
    } catch {
      // A previously saved unsafe endpoint can be replaced or cleared without reusing its credential.
      currentEndpoint = current.endpoint ?? fallback;
    }
    const target = input.baseUrl === undefined ? currentEndpoint : endpoint ?? fallback;
    if (target !== currentEndpoint && target !== fallback && !input.apiKey?.trim()) {
      throw new AiError('AI_ENDPOINT_KEY_REQUIRED');
    }
    if (input.apiKey !== undefined || (target !== currentEndpoint && target === fallback)) {
      const settingKey = keySetting(provider);
      if (input.apiKey?.trim()) {
        const valueEncrypted = Buffer.from(encryptToken(input.apiKey.trim()), 'utf8');
        const credential = { valueEncrypted, valuePlain: validateProviderBaseUrl(target, fallback) };
        await tx.appSetting.upsert({
          where: { orgId_settingKey: { orgId, settingKey } },
          create: { orgId, settingKey, ...credential }, update: credential,
        });
      } else await tx.appSetting.deleteMany({ where: { orgId, settingKey } });
    }
    if (input.baseUrl !== undefined) {
      const settingKey = endpointSetting(provider);
      if (endpoint) {
        await tx.appSetting.upsert({
          where: { orgId_settingKey: { orgId, settingKey } },
          create: { orgId, settingKey, valuePlain: endpoint }, update: { valuePlain: endpoint },
        });
      } else await tx.appSetting.deleteMany({ where: { orgId, settingKey } });
    }
  });
}

/** The web settings form also needs the editable endpoint, while MCP projects only provider metadata and status. */
export async function getAvailableProviders(orgId: string) {
  return Promise.all(Object.keys(catalog).map(async (id) => {
    const provider = getProviderConfig(id)!;
    try {
      const { apiKey, baseUrl } = await resolveProviderConnection(orgId, id);
      return { id, name: provider.name, baseUrl, hasKey: Boolean(apiKey), keyMask: apiKey ? '••••' : '' };
    } catch (err) {
      if (!(err instanceof AiError && err.code === 'AI_ENDPOINT_INVALID')) throw err;
      return { id, name: provider.name, baseUrl: '', hasKey: false, keyMask: '' };
    }
  }));
}
