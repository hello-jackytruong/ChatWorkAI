import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { availablePatOperations, publicPatCatalog } from '../src/modules/mcp-auth/token-catalog.js';
import { getMcpOperation } from '../src/modules/mcp-auth/operation-policy.js';
import { zaloPatGroups } from '../src/modules/mcp-auth/pat-zalo-catalog.js';

it('accounts for all 89 new Phase 05 tools and checks each canonical route, scope, and availability', () => {
  const entries = zaloPatGroups.flatMap(group => group.tools);
  const names = entries.map(tool => tool.name).sort();
  expect(names).toHaveLength(89);
  expect(new Set(names).size).toBe(89);
  expect(createHash('sha256').update(names.join('\n')).digest('hex'))
    .toBe('3c94ed56f71d368db5b721819df01f073c634187dbc59df95378d100de45d247');

  for (const group of zaloPatGroups) {
    for (const tool of group.tools) {
      expect(availablePatOperations(tool.name), tool.name).toEqual(tool.webPath ? [] : tool.operations);
      if (!tool.webPath) expect(Boolean(tool.nick), tool.name).toBe(Boolean(group.accountBound));
      for (const operation of tool.operations) {
        const [method, path] = operation.split(' ');
        const rule = getMcpOperation({ method, url: path!.replaceAll(':id', 'fixture') });
        expect(rule, tool.name + ' ' + operation).toMatchObject({ path, scope: tool.scope });
      }
    }
  }
});

it('removes grantable Zalo and Marketing operations when the PAT rollout is paused', () => {
  vi.stubEnv('MCP_PAT_ZALO_ENABLED', 'false');
  try {
    const catalog = publicPatCatalog();
    for (const definition of zaloPatGroups.flatMap(group => group.tools)) {
      const publicTool = catalog.flatMap(group => group.tools).find(tool => tool.name === definition.name);
      expect(publicTool, definition.name).toMatchObject({ available: false,
        reason: definition.webPath ? 'web_only' : 'rollout_disabled' });
      expect(availablePatOperations(definition.name), definition.name).toEqual([]);
    }
    expect(availablePatOperations('list_group_members')).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
