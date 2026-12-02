import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClient } from './client.ts';
import { createMcpServer } from './server.ts';

export async function openInternalMcp(
  tools: string[], authorize: Parameters<typeof createClient>[1], inject: typeof fetch,
) {
  const crm = createClient('http://127.0.0.1', authorize, inject);
  const server = createMcpServer(crm, {
    scopes: new Set(['crm:read', 'crm:write']), toolScopes: new Map(), resourceMetadata: '',
    allowedTools: new Set(tools), oauth: false,
  });
  const client = new Client({ name: 'zalocrm-workspace', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  async function close() {
    await Promise.allSettled([client.close(), server.close()]);
  }
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    return {
      tools: (await client.listTools()).tools,
      call: (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
