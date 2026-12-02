import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createClient } from './client.ts';
import { createMcpServer } from './server.ts';

const base = process.env.ZALOCRM_URL ?? 'http://localhost:3080';
const browserToken = process.env.ZALOCRM_TOKEN?.trim();
if (!browserToken) throw new Error('Set ZALOCRM_TOKEN to a CRM access token.');
const authorize = createClient(base, async () => ({ Authorization: 'Bearer ' + browserToken }));
const crm = createClient(base, async ({ method, url, traceId }) => {
  const { credential } = await authorize('/mcp/stdio/authorize', { method: 'POST', body: { method, url, toolAttemptId: traceId } });
  if (typeof credential !== 'string' || !credential) throw new Error('MCP authorization was denied.');
  return { Authorization: 'McpStdio ' + credential };
});
await createMcpServer(crm, undefined, true).connect(new StdioServerTransport());
