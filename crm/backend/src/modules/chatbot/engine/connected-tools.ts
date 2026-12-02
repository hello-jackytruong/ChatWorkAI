import { createHash, randomUUID } from 'node:crypto';
import type { ModelTool } from '../../ai/providers/openai-compat.js';
import type { BotConfig } from '../policy.js';
import { builtinToolCatalog } from './tools.js';
import { connectionCredential, listOrganizationConnections } from '../catalog/connections.js';
import type { Tx } from '../catalog/db.js';
import { connectedRequest } from './connected-transport.js';

type Server = {
  id: string;
  orgId: string;
  name: string;
  url: string;
  token?: string;
  revision?: number;
  readOnlyTools: string[];
  readOnlyCredentials: true;
};
const identifier = /^[a-zA-Z0-9_-]{1,48}$/;
const toolName = /^[a-zA-Z0-9_.-]{1,128}$/;
const remoteId = (server: string, tool: string) => 'mcp:' + server + '/' + tool;
export const botTools = (cfg: BotConfig | undefined, defaults: string[]) =>
  cfg?.toolIds == null
    ? defaults
    : cfg.toolIds.filter((id) => id.startsWith('mcp:') || defaults.includes(id));

function deploymentServers(orgId: string) {
  let configured: Server[];
  try {
    const raw: unknown = JSON.parse(process.env.CHATBOT_MCP_CONNECTIONS_JSON || '[]');
    configured = Array.isArray(raw) ? raw : [];
  } catch {
    configured = [];
  }
  const result = new Map<string, Server>();
  for (const item of configured) {
    if (
      !item ||
      item.orgId !== orgId ||
      typeof item.id !== 'string' ||
      !identifier.test(item.id) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      result.has(item.id)
    )
      continue;
    try {
      const url = new URL(item.url);
      if (
        url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && url.hostname === '127.0.0.1' && process.env.NODE_ENV === 'test')
      )
        continue;
      if (url.username || url.password || url.hash || url.search) continue;
      if (item.readOnlyCredentials !== true || !Array.isArray(item.readOnlyTools) ||
          (item.token != null && (typeof item.token !== 'string' || !item.token.trim())))
        continue;
      result.set(item.id, {
        ...item,
        url: url.href,
        readOnlyTools: [
          ...new Set(item.readOnlyTools.filter((n) => typeof n === 'string' && toolName.test(n))),
        ].slice(0, 32),
      });
    } catch {
      // A malformed deployment entry is unavailable to bots.
    }
  }
  return result;
}
async function servers(orgId: string, tx?: Tx) {
  const connections = deploymentServers(orgId);
  for (const connection of await listOrganizationConnections(orgId, tx)) {
    if (!connections.has(connection.id) && connection.enabled && connection.credentialReady)
      connections.set(connection.id, { ...connection, orgId, readOnlyCredentials: true });
  }
  return connections;
}
export async function connectedToolOptions(orgId: string, tx?: Tx) {
  return {
    tools: builtinToolCatalog(),
    connections: [...(await servers(orgId, tx)).values()].map((server) => ({
      id: server.id,
      name: server.name,
      tools: server.readOnlyTools.map((name) => ({ id: remoteId(server.id, name), name })),
    })),
  };
}
export async function connectedCatalog(orgId: string) {
  return {
    connections: [
      ...[...deploymentServers(orgId).values()].map(({ id, name, readOnlyTools }) =>
        ({ id, name, readOnlyTools, enabled: true, credentialReady: true, source: 'deployment' })),
      ...(await listOrganizationConnections(orgId)).map(connection => ({ ...connection, source: 'organization' })),
    ],
  };
}

type RpcResult = {
  tools?: {
    name: string;
    description?: string;
    annotations?: { readOnlyHint?: boolean };
    inputSchema?: {
      type?: string;
      properties?: Record<string, { type?: string; description?: string }>;
      required?: string[];
    };
  }[];
  isError?: boolean;
  content?: unknown[];
  protocolVersion?: string;
  nextCursor?: string;
};
const protocol = '2025-03-26';
async function connect(server: Server) {
  let session = '';
  let version = protocol;
  const discovery = AbortSignal.timeout(12000);
  let initializing = true;
  let secret = server.token;
  async function send(method: string, headers: Record<string, string>, signal: AbortSignal, body?: string) {
    // Reload the revocable reference before every RPC and best-effort session cleanup.
    secret = server.revision === undefined ? server.token : await connectionCredential(server.orgId, server.id, server.revision);
    const input = { method, headers: { ...headers, ...(secret ? { Authorization: 'Bearer ' + secret } : {}) }, signal, body };
    return server.revision === undefined ? fetch(server.url, { ...input, redirect: 'error' }) : connectedRequest(server.url, input);
  }
  function scrub(value: string) {
    if (!secret) return value;
    const encodings = new Set([secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')]);
    for (const credential of encodings) value = value.replaceAll(credential, '[redacted]');
    return value;
  }
  async function rpc(method: string, params: object, notification = false): Promise<RpcResult> {
    const id = notification ? undefined : randomUUID();
    const response = await send('POST', {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': version,
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      }, initializing ? AbortSignal.any([discovery, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
      JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    if (!response.ok) throw new Error('mcp_connection_unavailable');
    const header = response.headers.get('Mcp-Session-Id');
    if (header && header.length <= 160) session = header;
    if (notification) {
      void response.body?.cancel().catch(() => {});
      return {};
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('mcp_response_missing');
    const decoder = new TextDecoder();
    const streaming = response.headers.get('Content-Type')?.includes('text/event-stream') ?? false;
    let text = '',
      length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > 128 * 1024) throw new Error('mcp_response_too_large');
        text += decoder.decode(next.value, { stream: true });
        if (streaming) {
          const frames = text.split(/\r?\n\r?\n/);
          text = frames.pop() ?? '';
          for (const frame of frames) {
            const data = frame
              .split(/\r?\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trimStart())
              .join('\n');
            if (!data) continue;
            const packet = JSON.parse(data);
            if (packet.id === id) return packetResult(packet, id);
          }
        }
      }
      return packetResult(JSON.parse(text + decoder.decode()), id);
    } finally {
      void reader.cancel().catch(() => {});
    }
  }
  function packetResult(packet: { id?: string; result?: RpcResult }, id?: string) {
    if (packet.id !== id || !packet.result || packet.result.isError) throw new Error('mcp_tool_failed');
    return packet.result;
  }

  async function close() {
    if (!session) return;
    try {
      const current = (await servers(server.orgId)).get(server.id);
      if (!current || current.url !== server.url || current.token !== server.token ||
          current.revision !== server.revision) return;
      const response = await send('DELETE', {
        'Mcp-Session-Id': session,
        'MCP-Protocol-Version': version,
      }, AbortSignal.timeout(1000));
      void response.body?.cancel().catch(() => {});
    } catch {
      // Some servers expire their sessions instead of supporting DELETE.
    }
  }
  try {
    const answer = await rpc('initialize', {
      protocolVersion: protocol,
      capabilities: {},
      clientInfo: { name: 'ZaloCRM', version: '1.0' },
    });
    if (
      answer.protocolVersion !== protocol &&
      answer.protocolVersion !== '2025-06-18' &&
      answer.protocolVersion !== '2025-11-25'
    )
      throw new Error('mcp_protocol_unsupported');
    version = answer.protocolVersion;
    await rpc('notifications/initialized', {}, true);
    const tools: NonNullable<RpcResult['tools']> = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const result = await rpc('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw new Error('mcp_tools_missing');
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (
        !cursor ||
        cursor.length > 256 ||
        server.readOnlyTools.every((name) => tools.some((tool) => tool?.name === name))
      )
        break;
    }
    initializing = false;
    if (server.revision !== undefined) await connectionCredential(server.orgId, server.id, server.revision);
    return { rpc, tools, close, scrub };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function openConnectedTools(orgId: string, selection: string[]) {
  const result = await Promise.all(
    [...(await servers(orgId)).values()]
      .filter((server) => server.readOnlyTools.some((name) => selection.includes(remoteId(server.id, name))))
      .slice(0, 8)
      .map(async (server) => {
        let cleanup: (() => Promise<void>) | undefined;
        try {
          const { tools, rpc, close, scrub } = await connect(server);
          cleanup = close;
          const used = new Set<string>();
          const approved = tools.flatMap((tool) => {
            if (!tool || typeof tool.name !== 'string') return [];
            const id = remoteId(server.id, tool.name);
            if (
              used.has(id) ||
              !server.readOnlyTools.includes(tool.name) ||
              !selection.includes(id) ||
              tool.annotations?.readOnlyHint !== true ||
              tool.inputSchema?.type !== 'object'
            )
              return [];
            const properties = tool.inputSchema.properties ?? {};
            const required = tool.inputSchema.required ?? [];
            if (
              Array.isArray(properties) ||
              typeof properties !== 'object' ||
              !Array.isArray(required) ||
              Object.keys(properties).length > 16 ||
              required.some((key) => !Object.hasOwn(properties, key)) ||
              Object.entries(properties).some(
                ([key, value]) =>
                  !identifier.test(key) ||
                  !['string', 'integer', 'number', 'boolean'].includes(value?.type ?? ''),
              )
            )
              return [];
            const name = 'mcp_' + createHash('sha256').update(id).digest('hex').slice(0, 36);
            const schema: ModelTool = {
              type: 'function',
              function: {
                name,
                description: scrub(typeof tool.description === 'string' ? tool.description : tool.name).slice(
                  0,
                  600,
                ),
                parameters: {
                  type: 'object',
                  properties: Object.fromEntries(
                    Object.entries(properties).map(([key, value]) => [
                      key,
                      {
                        type: value.type,
                        description:
                          typeof value.description === 'string' ? scrub(value.description).slice(0, 200) : undefined,
                      },
                    ]),
                  ),
                  required,
                  additionalProperties: false,
                },
              },
            };
            used.add(id);
            return [
              {
                id,
                name,
                server: server.id,
                tool: tool.name,
                schema,
                close,
                call: async (args: Record<string, unknown>) => {
                  if (
                    !Object.entries(args).every(([key, value]) => {
                      if (!Object.hasOwn(properties, key)) return false;
                      const type = properties[key].type;
                      if (type === 'string') return typeof value === 'string' && value.length <= 2000;
                      if (type === 'boolean') return typeof value === 'boolean';
                      return (
                        typeof value === 'number' &&
                        Number.isFinite(value) &&
                        (type !== 'integer' || Number.isSafeInteger(value))
                      );
                    }) ||
                    required.some((key) => !Object.hasOwn(args, key))
                  )
                    throw new Error('invalid_tool_arguments');
                  const current = (await servers(orgId)).get(server.id);
                  if (!current || current.url !== server.url || current.token !== server.token ||
                      current.revision !== server.revision ||
                      !current.readOnlyTools.includes(tool.name)) throw new Error('mcp_connection_revoked');
                  const response = await rpc('tools/call', { name: tool.name, arguments: args });
                  if (server.revision !== undefined)
                    await connectionCredential(server.orgId, server.id, server.revision);
                  const content = (response.content ?? [])
                    .flatMap((part) => {
                      const p = part as { type?: string; text?: string };
                      return p?.type === 'text' && typeof p.text === 'string' ? [p.text] : [];
                    })
                    .join('\n');
                  return { content: scrub(content).slice(0, 8000) };
                },
              },
            ];
          });
          if (!approved.length) await close();
          return approved;
        } catch {
          await cleanup?.();
          return [];
        }
      }),
  );
  return result.flat();
}
export async function checkConnectedTools(orgId: string, connection: string, selection?: string[]) {
  const server = (await servers(orgId)).get(connection);
  if (!server) return null;
  const selected = server.readOnlyTools.map((name) => remoteId(server.id, name))
    .filter(id => selection === undefined || selection.includes(id));
  const available = await openConnectedTools(orgId, selected);
  await Promise.all([...new Set(available.map((tool) => tool.close))].map((close) => close()));
  return { ready: available.length > 0, tools: available.map(({ id, tool }) => ({ id, name: tool })) };
}
