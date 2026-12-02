import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { assistantPatGroups } from '../src/modules/mcp-auth/pat-assistant-catalog.js';
import { getMcpOperation } from '../src/modules/mcp-auth/operation-policy.js';

it('accounts for every Phase 3 tool and gives each selectable route its runtime scope', () => {
  const tools = assistantPatGroups.flatMap(group => group.tools);
  expect(tools).toHaveLength(85);
  expect(new Set(tools.map(tool => tool.name)).size).toBe(85);
  const entries = tools.map(tool => `${tool.name} ${tool.scope}`).sort();
  expect(createHash('sha256').update(entries.join('\n')).digest('hex'))
    .toBe('ffea548aa7c150cc36c956c728747c124ced7de646a1cf6dae788b427e6fe17f');
  for (const group of assistantPatGroups) {
    expect(group.rollout).toBe('assistant');
    for (const tool of group.tools) {
      expect(tool.operations.length).toBeGreaterThan(0);
      if (tool.webPath) continue;
      expect(Boolean(tool.nick)).toBe(Boolean(group.accountBound));
      for (const operation of tool.operations) {
        const [method, path] = operation.split(' ');
        const rule = getMcpOperation({ method, url: path.replaceAll(':id', 'fixture-id') });
        expect(rule?.scope, operation).toBe(tool.scope);
        expect(rule?.path, operation).toBe(path);
      }
    }
  }
});

it('keeps credential and non-versioned live effects in the signed-in CRM', () => {
  const tools = assistantPatGroups.flatMap(group => group.tools);
  const webPath = (name: string) => tools.find(tool => tool.name === name)?.webPath;
  expect(webPath('configure_chatbot_mcp_connection')).toBe('/assistants/connections');
  expect(webPath('approve_chatbot_assistance')).toBe('/assistants/history');
  expect(webPath('approve_chatbot_reply_draft')).toBe('/chat');
});
