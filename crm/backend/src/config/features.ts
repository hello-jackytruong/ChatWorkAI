export function isMcpOAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.MCP_OAUTH_ENABLED?.trim().toLowerCase();
  if (flag === 'true' || flag === '1') return true;
  if (flag === 'false' || flag === '0') return false;
  if (flag) throw new Error('MCP_OAUTH_ENABLED must be true or false');

  return Boolean(env.MCP_OAUTH_COOKIE_KEY?.trim() && env.MCP_OAUTH_JWKS_JSON?.trim() &&
    [env.MCP_OAUTH_CLIENTS_JSON, env.MCP_OAUTH_CIMD_CLIENTS_JSON]
      .some((clients) => clients?.trim() && !/^\[\s*\]$/.test(clients.trim())));
}

export function isEnabledByDefault(value: string | undefined): boolean {
  return !['0', 'false'].includes(value?.trim().toLowerCase() ?? '');
}

export function isMcpPatCombinedEnabled(env: NodeJS.ProcessEnv = process.env) {
  const flag = env.MCP_PAT_COMBINED_ENABLED?.trim().toLowerCase();
  return !flag || flag === '1' || flag === 'true';
}

export const isMcpPatEnabled = () => isEnabledByDefault(process.env.MCP_PAT_ENABLED);
export const isMcpPatIssuanceEnabled = () => isMcpPatEnabled() && isEnabledByDefault(process.env.MCP_PAT_ISSUE_ENABLED);
const patRolloutFlags = {
  inbox: 'MCP_PAT_INBOX_ENABLED',
  assistant: 'MCP_PAT_ASSISTANT_ENABLED',
  organization: 'MCP_PAT_ORGANIZATION_ENABLED',
  zalo: 'MCP_PAT_ZALO_ENABLED',
} as const;
export function isMcpPatRolloutEnabled(rollout: keyof typeof patRolloutFlags, env: NodeJS.ProcessEnv = process.env) {
  const flag = env[patRolloutFlags[rollout]];
  return flag === undefined || ['1', 'true'].includes(flag.trim().toLowerCase());
}
export const isMcpPatInboxEnabled = (env?: NodeJS.ProcessEnv) => isMcpPatRolloutEnabled('inbox', env);
export const isMcpInternalEnabled = () => isEnabledByDefault(process.env.MCP_INTERNAL_ENABLED);

export function isChatbotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isEnabledByDefault(env.CHATBOT_ENABLED);
}

export function isChatbotLiveSendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isChatbotEnabled(env) && isEnabledByDefault(env.CHATBOT_LIVE_SEND_ENABLED);
}

export function isChatbotMcpWritesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isChatbotLiveSendEnabled(env) && isEnabledByDefault(env.CHATBOT_MCP_WRITES);
}
