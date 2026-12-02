import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { assistantPatGroups } from '../src/modules/mcp-auth/pat-assistant-catalog.js';
import { getMcpOperation } from '../src/modules/mcp-auth/operation-policy.js';

it('accounts for every Phase 3 tool and gives each selectable route its runtime scope', () => {
  const inventory = readFileSync(new URL('../../../plans/261202-1353-zalocrm-mcp-token-catalog-expansion/inventory.csv', import.meta.url), 'utf8');
  const rows = inventory.split(/\r?\n/).filter(line => line.startsWith('3,'));
  const expected = rows.map(line => {
    const [, name] = line.match(/^3,(?:"[^"]+"|[^,]+),([^,]+),/) ?? [];
    const [, scope] = line.match(/,(crm:(?:read|write|admin)),/) ?? [];
    return [name, scope];
  });
  const tools = assistantPatGroups.flatMap(group => group.tools);
  expect(tools).toHaveLength(85);
  expect(tools.map(tool => [tool.name, tool.scope]).sort()).toEqual(expected.sort());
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
