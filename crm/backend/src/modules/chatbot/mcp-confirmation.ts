import type { FastifyRequest } from 'fastify';
import { BotError } from './policy.js';

export function mcpRequest(req: FastifyRequest) {
  return req.headers['x-zalocrm-mcp-client'] === 'stdio' || req.headers['x-zalocrm-mcp-credential'] !== undefined;
}

export function confirmMcpEffect(req: FastifyRequest, accepted: unknown) {
  if (mcpRequest(req) && accepted !== true)
    throw new BotError('Cần xác nhận thao tác.');
}
