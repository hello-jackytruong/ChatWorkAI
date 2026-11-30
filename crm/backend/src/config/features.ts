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
