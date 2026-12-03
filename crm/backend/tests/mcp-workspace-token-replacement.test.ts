import { expect, it } from 'vitest';
import { capReplacementGrant, describeReplacement } from '../src/modules/mcp-auth/workspace-token-replacements.js';
import { readCombinedTokenSnapshot, type CombinedTokenTool, type NickGrants } from '../src/modules/mcp-auth/workspace-token-snapshot.js';

const operation = { method: 'GET', path: '/api/v1/conversations/:id' };
const readTool: CombinedTokenTool = {
  name: 'get_conversation', groupId: 'chat_read', scope: 'crm:read', scopeMode: 'nick', nickPermission: 'read',
  operations: [operation],
};
const caps: NickGrants = { read: ['original'], chat: [], admin: [] };

it('reports scope changes for a tool with the same name and route', () => {
  const changed: CombinedTokenTool = { ...readTool, nickPermission: 'chat' };
  const other: CombinedTokenTool = { ...readTool, name: 'list_conversations', nickPermission: 'chat' };
  const both: NickGrants = { ...caps, chat: ['original'] };
  const diff = describeReplacement({ tools: [readTool, other], nickGrants: both },
    { tools: [changed, other], nickGrants: both });
  expect(diff).toMatchObject({ changedTools: [
    { name: 'get_conversation', before: { nickPermission: 'read' }, after: { nickPermission: 'chat' } },
  ] });
});

it('copies only historical routes and nick ceilings from the source', () => {
  const expanded = { ...readTool, operations: [...readTool.operations, { ...operation, path: '/api/v1/conversations' }] };
  const capped = capReplacementGrant({ tools: [expanded], nickGrants: { ...caps, read: ['original', 'new'] } },
    { tools: [readTool], nickGrants: caps });
  expect(capped).toEqual({ tools: [readTool], nickGrants: caps });
});

it('normalizes v1 operation metadata while retaining the exact grant in replacement comparisons', () => {
  const send = { method: 'POST', path: '/api/v1/conversations/:id/messages' };
  const sendTool: CombinedTokenTool = {
    name: 'send_message', groupId: 'chat_send', scope: 'crm:write', scopeMode: 'nick', nickPermission: 'chat', operations: [send],
  };
  const snapshot = {
    version: 1, selection: { mode: 'full' }, nickSelection: { mode: 'allEligible' },
    tools: [{ ...sendTool, operations: [{ ...send, requiresApproval: true }] }],
    nickGrants: { read: [], chat: ['original'], admin: [] },
  };
  const normalized = readCombinedTokenSnapshot(snapshot);
  expect(normalized).toEqual({ ...snapshot, version: 2, tools: [sendTool] });
  expect(readCombinedTokenSnapshot({ ...snapshot, version: 2 })).toBeUndefined();
  expect(readCombinedTokenSnapshot({ ...snapshot, tools: [sendTool] })).toBeUndefined();
  const replacement = capReplacementGrant({ tools: [sendTool], nickGrants: snapshot.nickGrants }, normalized!);
  expect(describeReplacement(normalized!, replacement)).toMatchObject({
    added: { operations: [] }, removed: { operations: [] }, unchanged: { operations: [{ tool: sendTool.name, ...send }] },
  });
});
