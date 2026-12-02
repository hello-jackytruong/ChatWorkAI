import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { executeMcpTool, type CrmClient } from './client.ts';

export type ChatbotGrant = {
  tools: string[];
  assistantRunId?: string;
  execute: (name: string, args: Record<string, string>, client: CrmClient) => Promise<unknown>;
};

// A run-scoped worker has its own registry. No external chat, file or discovery tools are attached.
export function chatbotServer(grant: ChatbotGrant, client: CrmClient) {
  const server = new McpServer({ name: 'zalocrm-chatbot', version: '1' });
  const add = (name: string, schema: z.ZodRawShape) => {
    if (!grant.tools.includes(name)) return;
    const input = z.strictObject(schema);
    server.registerTool(name, { inputSchema: input, description: name }, async (args) => {
      const result = await executeMcpTool(name, () => grant.execute(name, args as Record<string, string>, client), true);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
  };
  add('add_contact_note', { body: z.string().min(1).max(2000) });
  add('create_appointment', {
    appointmentDate: z.iso.date(),
    appointmentTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
    title: z.string().min(1).max(200),
  });
  return server;
}
