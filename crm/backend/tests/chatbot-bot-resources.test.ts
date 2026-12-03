import { signFixtureAccess } from './auth-session-fixture.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from '@fastify/jwt';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelTool, TurnMessage } from '../src/modules/ai/providers/openai-compat.js';
import { catalogApp } from './chatbot-assistant-fixture.js';

const documentTools = ['list_documents', 'search_documents', 'read_document'];
const question = 'Lịch ghi danh';
const connectorToken = 'fixture-token';
const sessionId = 'fixture-session';
const protocol = '2025-06-18';
const lookup = 'mcp:catalog/lookup_catalog';
const lookupDescription = 'Read course catalog';
const toolNames = (turn: ModelRequest) => (turn.tools ?? []).map((tool) => tool.function.name);

type ModelRequest = { messages: TurnMessage[]; tools?: ModelTool[] };
type RpcRequest = { id?: string; method: string; params: object };
type Document = { id: string; versionId: string; chunkId: string };
type ScriptedTurn = (turn: ModelRequest) => ReturnType<typeof toolCall>[];

function toolCall(name: string, args: object, id = name) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

function sendJson(res: ServerResponse, body: object) {
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('assistant resource selections', () => {
  const f = catalogApp({ bots: true });
  let engine: FastifyInstance, token: string;
  const turns: ModelRequest[] = [];
  const scriptedTurns: ScriptedTurn[] = [];
  const connectorRequests: {
    path: string;
    packet: RpcRequest;
    headers: IncomingMessage['headers'];
  }[] = [];
  const server = createServer((req, res) => {
    void handleFixture(req, res).catch(() => res.writeHead(400).end());
  });
  let restoreFetch: (() => void) | undefined;

  async function handleFixture(req: IncomingMessage, res: ServerResponse) {
    if (req.url === '/v1/chat/completions') {
      const turn = await readJson<ModelRequest>(req);
      turns.push(turn);
      const calls = scriptedTurns.shift()?.(turn) ?? [];
      const customerProtocol = Array.isArray(JSON.parse(turn.messages[1].content!).triggers);
      const text = 'Bạn có thể đăng ký ngay.';
      const answer = customerProtocol
        ? { decision: 'reply', reason: 'answer', messages: [text], reaction: null }
        : { decision: 'reply', text };
      sendJson(res, {
        model: 'gpt-4.1-mini',
        choices: [
          {
            finish_reason: calls.length ? 'tool_calls' : 'stop',
            message: calls.length
              ? { content: null, tool_calls: calls }
              : { content: JSON.stringify(answer) },
          },
        ],
      });
      return;
    }
    if (!req.url?.startsWith('/mcp/')) return res.writeHead(404).end();
    const packet: RpcRequest =
      req.method === 'DELETE' ? { method: 'DELETE', params: {} } : await readJson<RpcRequest>(req);
    connectorRequests.push({ path: req.url, packet, headers: req.headers });
    if (req.url !== '/mcp/catalog' || req.headers.authorization !== `Bearer ${connectorToken}`)
      return res.writeHead(403).end();
    const respond = (result: object) => sendJson(res, { jsonrpc: '2.0', id: packet.id, result });
    if (packet.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', sessionId);
      return respond({
        protocolVersion: protocol,
        capabilities: { tools: {} },
        serverInfo: { name: 'Catalog', version: '1' },
      });
    }
    if (req.headers['mcp-session-id'] !== sessionId || req.headers['mcp-protocol-version'] !== protocol)
      return res.writeHead(400).end();
    if (req.method === 'DELETE') return res.writeHead(204).end();
    if (packet.method === 'notifications/initialized') return res.writeHead(202).end();
    if (packet.method === 'tools/list') {
      const inputSchema = {
        type: 'object',
        properties: { course: { type: 'string' } },
        required: ['course'],
      };
      return respond({
        tools: [
          {
            name: 'lookup_catalog', description: lookupDescription,
            annotations: { readOnlyHint: true }, inputSchema,
          },
          { name: 'lookup_archive', annotations: { readOnlyHint: true }, inputSchema },
          { name: 'edit_catalog', annotations: { readOnlyHint: false }, inputSchema },
        ],
      });
    }
    if (packet.method !== 'tools/call') return res.writeHead(404).end();
    const result = { content: [{ type: 'text', text: 'Catalog entry for HSK3' }] };
    const event = { jsonrpc: '2.0', id: packet.id, result };
    return res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(`event: message\ndata: ${JSON.stringify(event)}\n\n`);
  }

  beforeAll(async () => {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const fetchLoopback = globalThis.fetch;
    const fetchGuard = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (new URL(input instanceof Request ? input.url : input).origin !== baseUrl)
        throw new Error('Unexpected network request from bot resource test');
      return fetchLoopback(input, init);
    });
    restoreFetch = () => fetchGuard.mockRestore();
    const { config } = await import('../src/config/index.js');
    config.openaiBaseUrl = baseUrl;
    const foreign = await f.pool().query('SELECT id FROM organizations WHERE id<>$1', [f.org()]);
    vi.stubEnv(
      'CHATBOT_MCP_CONNECTIONS_JSON',
      JSON.stringify([
        {
          id: 'catalog', orgId: f.org(), name: 'Course catalog', url: `${baseUrl}/mcp/catalog`,
          token: connectorToken, readOnlyCredentials: true, readOnlyTools: ['lookup_catalog', 'lookup_archive', 'edit_catalog'],
        },
        {
          id: 'archive', orgId: f.org(), name: 'Archive', url: `${baseUrl}/mcp/archive`,
          readOnlyCredentials: true, readOnlyTools: ['lookup'],
        },
        {
          id: 'foreign', orgId: foreign.rows[0].id, name: 'Foreign service', url: `${baseUrl}/mcp/foreign`,
          readOnlyCredentials: true, readOnlyTools: ['lookup'],
        },
      ]),
    );
    vi.stubEnv('CHATBOT_MCP_WRITES', 'false');
    const owner = await f.pool().query<{ id: string; email: string }>(
      "SELECT id,email FROM users WHERE org_id=$1 AND role='owner'",
      [f.org()],
    );
    engine = Fastify();
    await engine.register(jwt, { secret: randomUUID() });
    await engine.register((await import('../src/modules/chatbot/engine/routes.js')).registerEngineRoutes);
    token = await signFixtureAccess(engine, f.pool(), owner.rows[0].id, f.org());
  });

  afterAll(async () => {
    restoreFetch?.();
    try {
      await engine?.close();
    } finally {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
  });

  async function publishAssistant(name: string) {
    const draft = await f.call('POST', '/assistants', {
      name, provider: 'openai', model: 'gpt-4.1-mini', toolAllowlist: documentTools,
    });
    expect(draft.statusCode, draft.body).toBe(201);
    const { id, revision } = draft.json();
    const published = await f.call('POST', `/assistants/${id}/publish`, { expectedRevision: revision });
    expect(published.statusCode, published.body).toBe(200);
    return id as string;
  }

  async function publishDocument(title: string, scope: object = {}, who = 'owner'): Promise<Document> {
    const draft = await f.call('POST', '/documents', { title, text: `${question}. ${title}`, ...scope }, who);
    expect(draft.statusCode, draft.body).toBe(201);
    const { id, versionId } = draft.json();
    const preview = await f.call('GET', `/documents/versions/${versionId}/preview`, undefined, who);
    expect(preview.statusCode, preview.body).toBe(200);
    const published = await f.call('POST', `/documents/versions/${versionId}/publish`, {}, who);
    expect(published.statusCode, published.body).toBe(200);
    return { id, versionId, chunkId: preview.json().chunks[0].chunkId };
  }

  function simulate(botId: string, accountId: string) {
    return engine.inject({
      method: 'POST', url: `/api/v1/chatbot/bots/${botId}/try`,
      headers: { authorization: `Bearer ${token}` }, payload: { accountId, text: question },
    });
  }

  async function tryBot(botId: string, accountId: string, ...script: ScriptedTurn[]) {
    const start = turns.length;
    scriptedTurns.splice(0, scriptedTurns.length, ...script);
    const response = await simulate(botId, accountId);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json(), response.body).toMatchObject({ decision: 'reply', evidenceAvailable: true });
    expect(scriptedTurns).toEqual([]);
    return { requests: turns.slice(start), steps: response.json().steps };
  }

  async function updateAssistant(id: string, settings: object) {
    const current = (await f.call('GET', '/assistants/' + id)).json();
    const saved = await f.call('PUT', '/assistants/' + id, { expectedRevision: current.revision, ...settings });
    if (saved.statusCode !== 200) return saved;
    return f.call('POST', '/assistants/' + id + '/publish', { expectedRevision: saved.json().revision });
  }

  it('shares the published assistant resources across channels and rejects bot-level overrides', async () => {
    const account = f.account();
    const assistant = await publishAssistant('Primary assistant');
    const otherAssistant = await publishAssistant('Other assistant');
    const chosen = await publishDocument('Chosen schedule', { assistantId: assistant });
    const omitted = await publishDocument('Omitted schedule');
    const wrongAccount = await publishDocument('Second account schedule', { accountId: f.account(2) });
    const wrongAssistant = await publishDocument('Other assistant schedule', { assistantId: otherAssistant });
    const foreign = await publishDocument('Foreign schedule', {}, 'foreign');
    const create = await f.call('POST', '/bots', {
      name: 'Primary bot', assistantId: assistant, accountIds: [account, f.account(2)], mode: 'draft',
    });
    expect(create.statusCode, create.body).toBe(200);
    const created = create.json().bot;
    const patch = (config: object) => f.call('PATCH', '/bots/' + created.id, { expectedRevision: created.revision, config });
    for (const config of [{ documentIds: [chosen.id] }, { permission: 'full' }, { toolIds: documentTools },
      { exceptions: [{ accountId: account, chatId: 'peer', permission: 'full' }] }]) {
      expect((await patch(config)).statusCode).toBe(422);
    }

    const options = await f.call('GET', '/assistant-resource-options?assistantId=' + assistant);
    expect(options.statusCode, options.body).toBe(200);
    expect(options.json().documents.map((doc: { id: string }) => doc.id)).toEqual([chosen.id, omitted.id, wrongAccount.id]);
    for (const doc of [wrongAssistant, foreign]) {
      const rejected = await updateAssistant(assistant, { documentIds: [doc.id] });
      expect(rejected.statusCode, rejected.body).toBe(422);
    }

    const evidence = (turn: ModelRequest) => JSON.parse(turn.messages[1].content!).evidence;
    const emptyBefore = await tryBot(created.id, account);
    expect(evidence(emptyBefore.requests[0])).toEqual([]);
    const selected = await updateAssistant(assistant, { documentIds: [chosen.id, wrongAccount.id], toolAllowlist: documentTools });
    expect(selected.statusCode, selected.body).toBe(200);
    expect(evidence((await tryBot(created.id, f.account(2))).requests[0]).map((source: Document) => source.versionId).sort())
      .toEqual([chosen.versionId, wrongAccount.versionId].sort());
    const read = (doc: Document, label: string) =>
      toolCall('read_document', { versionId: doc.versionId, chunkId: doc.chunkId }, label);
    const result = await tryBot(
      created.id,
      account,
      () => [
        toolCall('list_documents', {}), toolCall('search_documents', { query: question }),
        read(chosen, 'chosen'), read(omitted, 'omitted'),
      ],
      () => [
        read(wrongAccount, 'wrong_account'), read(wrongAssistant, 'wrong_assistant'), read(foreign, 'foreign'),
      ],
    );
    expect(evidence(result.requests[0])).toMatchObject([{ versionId: chosen.versionId }]);
    const outputs = result.requests.at(-1)!.messages.filter((m) => m.role === 'tool');
    expect(outputs.map((m) => m.tool_call_id)).toEqual([
      'list_documents', 'search_documents', 'chosen', 'omitted', 'wrong_account', 'wrong_assistant', 'foreign',
    ]);
    expect(outputs.map((m) => JSON.parse(m.content!))).toMatchObject([
      [{ documentId: chosen.id }], [{ versionId: chosen.versionId }], [{ versionId: chosen.versionId }],
      [], [], [], [],
    ]);

    const clear = await updateAssistant(assistant, { permission: 'suggest', documentIds: [chosen.id] });
    expect(clear.statusCode, clear.body).toBe(200);
    const empty = await tryBot(created.id, account);
    expect(toolNames(empty.requests[0])).toEqual([]);
    expect(evidence(empty.requests[0])).toMatchObject([{ versionId: chosen.versionId }]);
    expect((await f.call('DELETE', '/bots/' + created.id, { expectedRevision: created.revision })).statusCode).toBe(200);
  }, 30_000);

  it('scopes connector discovery and invokes only the selected read-only tool over local HTTP', async () => {
    const account = f.account(2);
    const assistant = await publishAssistant('MCP assistant');
    const options = await f.call('GET', `/assistant-resource-options?assistantId=${assistant}`);
    expect(options.statusCode, options.body).toBe(200);
    expect(options.json().connections.map((connection: { id: string }) => connection.id)).toEqual([
      'catalog', 'archive',
    ]);
    expect(options.body).not.toContain(connectorToken);
    const foreign = await f.call('GET', '/assistant-resource-options', undefined, 'foreign');
    expect(foreign.statusCode, foreign.body).toBe(200);
    expect(foreign.json().connections.map((connection: { id: string }) => connection.id)).toEqual(['foreign']);
    expect(connectorRequests).toEqual([]);
    expect((await f.call('POST', '/mcp-connections/foreign/test')).statusCode).toBe(404);
    expect((await f.call('POST', '/mcp-connections/catalog/test', undefined, 'foreign')).statusCode)
      .toBe(404);
    expect(connectorRequests).toEqual([]);
    const checked = await f.call('POST', '/mcp-connections/catalog/test');
    expect(checked.statusCode, checked.body).toBe(200);
    expect(checked.json()).toEqual({
      ready: true,
      tools: [
        { id: lookup, name: 'lookup_catalog' },
        { id: 'mcp:catalog/lookup_archive', name: 'lookup_archive' },
      ],
    });
    const discovery = connectorRequests.splice(0);
    expect(discovery.map(({ packet }) => packet.method)).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'DELETE',
    ]);

    expect((await updateAssistant(assistant, { mcpToolIds: ['mcp:foreign/lookup'] })).statusCode).toBe(422);
    const configured = await updateAssistant(assistant, { toolAllowlist: [], mcpToolIds: [lookup] });
    expect(configured.statusCode, configured.body).toBe(200);
    const saved = await f.call('POST', '/bots', {
      name: 'Connector bot', assistantId: assistant, accountIds: [account], mode: 'draft',
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const readOnly = await tryBot(saved.json().bot.id, account);
    expect(toolNames(readOnly.requests[0])).toEqual([]);
    expect(connectorRequests).toEqual([]);
    expect((await updateAssistant(assistant, { permission: 'write' })).statusCode).toBe(200);
    const { requests, steps } = await tryBot(saved.json().bot.id, account, (turn) => {
      const selected = turn.tools?.find((tool) => tool.function.description === lookupDescription);
      return selected ? [toolCall(selected.function.name, { course: 'HSK3' }, 'catalog_call')] : [];
    });
    expect(requests[0].tools?.map((tool) => tool.function.description)).toEqual([lookupDescription]);
    expect(requests[1].messages.filter((m) => m.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'catalog_call', content: '{"content":"Catalog entry for HSK3"}' },
    ]);
    expect(connectorRequests.map(({ path, packet }) => [path, packet.method])).toEqual([
      ['/mcp/catalog', 'initialize'], ['/mcp/catalog', 'notifications/initialized'],
      ['/mcp/catalog', 'tools/list'], ['/mcp/catalog', 'tools/call'], ['/mcp/catalog', 'DELETE'],
    ]);
    expect(connectorRequests[3].packet.params).toEqual({
      name: 'lookup_catalog', arguments: { course: 'HSK3' },
    });
    for (const cleanup of [discovery.at(-1), connectorRequests.at(-1)]) {
      expect(cleanup?.headers).toMatchObject({
        authorization: `Bearer ${connectorToken}`,
        'mcp-session-id': sessionId,
        'mcp-protocol-version': protocol,
      });
    }
    expect(steps).toContainEqual(expect.objectContaining({
      kind: 'tool', name: 'lookup_catalog', status: 'ok',
      detail: expect.objectContaining({ server: 'catalog', remoteMcp: true, invocationId: 'catalog_call' }),
    }));
  }, 30_000);
});

vi.mock('../src/modules/ai/providers/provider-http.js', async importOriginal => {
  const { mockChatbotProviderHttp } = await import('./chatbot-db-fixture.js');
  return mockChatbotProviderHttp(await importOriginal<typeof import('../src/modules/ai/providers/provider-http.js')>());
});
