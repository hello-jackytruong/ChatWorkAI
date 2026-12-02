import { describe, expect, it } from 'vitest';
import {
  isChatbotEnabled,
  isChatbotLiveSendEnabled,
  isChatbotMcpWritesEnabled,
  isEnabledByDefault,
  isMcpOAuthEnabled,
} from '../src/config/features.js';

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

describe('chatbot defaults', () => {
  const modes = (env: NodeJS.ProcessEnv = {}) =>
    [isChatbotEnabled(env), isChatbotLiveSendEnabled(env), isChatbotMcpWritesEnabled(env)];

  it('enables the chatbot, channel delivery, and CRM writes without environment overrides', () => {
    expect(modes()).toEqual([true, true, true]);
    expect(modes({
      CHATBOT_ENABLED: '',
      CHATBOT_LIVE_SEND_ENABLED: '',
      CHATBOT_MCP_WRITES: '',
    })).toEqual([true, true, true]);
  });

  it('applies individual opt-outs and keeps dependent actions disabled', () => {
    expect(modes({ CHATBOT_MCP_WRITES: '0' })).toEqual([true, true, false]);
    expect(modes({ CHATBOT_LIVE_SEND_ENABLED: ' FALSE ', CHATBOT_MCP_WRITES: 'true' }))
      .toEqual([true, false, false]);
    expect(modes({ CHATBOT_ENABLED: 'false', CHATBOT_LIVE_SEND_ENABLED: 'true', CHATBOT_MCP_WRITES: 'true' }))
      .toEqual([false, false, false]);
  });
});
