import { describe, expect, it } from 'vitest';
import { isEnabledByDefault, isMcpOAuthEnabled } from '../src/config/features.js';

describe('MCP OAuth enablement', () => {
  const keys = { MCP_OAUTH_COOKIE_KEY: 'configured', MCP_OAUTH_JWKS_JSON: 'configured' };

  it('enables configured clients by default and respects an explicit opt-out', () => {
    const configured = { ...keys, MCP_OAUTH_CIMD_CLIENTS_JSON: '[{}]' };
    expect(isMcpOAuthEnabled(configured)).toBe(true);
    expect(isMcpOAuthEnabled({ ...configured, MCP_OAUTH_ENABLED: 'false' })).toBe(false);
  });

  it('starts CRM when OAuth is unconfigured and supports an explicit strict opt-in', () => {
    expect(isMcpOAuthEnabled({})).toBe(false);
    expect(isMcpOAuthEnabled({ ...keys, MCP_OAUTH_CLIENTS_JSON: '[ ]' })).toBe(false);
    expect(isMcpOAuthEnabled({ MCP_OAUTH_ENABLED: 'true' })).toBe(true);
    expect(() => isMcpOAuthEnabled({ MCP_OAUTH_ENABLED: 'typo' })).toThrow('MCP_OAUTH_ENABLED');
  });
});

it('keeps background synchronization on unless explicitly disabled', () => {
  expect(isEnabledByDefault(undefined)).toBe(true);
  expect(isEnabledByDefault('0')).toBe(false);
  expect(isEnabledByDefault(' FALSE ')).toBe(false);
});
