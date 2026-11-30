import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createClient } from './client.ts';
import { createMcpServer } from './server.ts';

const crm = createClient(process.env.ZALOCRM_URL ?? 'http://localhost:3080', process.env.ZALOCRM_TOKEN ?? '');
await createMcpServer(crm).connect(new StdioServerTransport());
