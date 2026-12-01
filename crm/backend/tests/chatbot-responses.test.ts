import { afterEach, expect, it, vi } from 'vitest';
import { openaiTurn, type TurnMessage } from '../src/modules/ai/providers/openai-compat.js';

afterEach(() => vi.unstubAllGlobals());

it('uses medium reasoning and preserves tool correlation across a stateless Luna dialogue', async () => {
  const tool = {
    type: 'function' as const,
    function: {
      name: 'list_documents',
      description: 'List documents',
      parameters: { type: 'object', properties: {} },
    },
  };
  const continuation = [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'list_documents', arguments: '{}' },
  ];
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ status: 'completed', output: continuation }))
    .mockResolvedValueOnce(
      Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
        usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
      }),
    );
  vi.stubGlobal('fetch', fetch);
  const messages: TurnMessage[] = [{ role: 'user', content: 'Tra tài liệu' }];
  const input = {
    apiKey: 'test',
    baseUrl: 'http://localhost:1234',
    model: 'gpt-5.6-luna',
    reasoning: 'medium',
    messages,
    tools: [tool],
  };
  const first = await openaiTurn(input);
  expect(first.calls).toEqual([{ id: 'call_1', name: 'list_documents', args: {} }]);
  expect(JSON.stringify(first)).not.toContain('opaque');
  messages.push(first.message, { role: 'tool', tool_call_id: 'call_1', content: '[]' });
  const last = await openaiTurn(input);
  const [url, req] = fetch.mock.calls[1];
  expect(url).toBe(input.baseUrl + '/v1/responses');
  expect(JSON.parse(req.body)).toMatchObject({
    store: false,
    reasoning: { effort: 'medium' },
    tools: [{ name: 'list_documents' }],
    input: [messages[0], ...continuation, { type: 'function_call_output', call_id: 'call_1', output: '[]' }],
  });
  expect(last).toMatchObject({
    text: 'done',
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  });
});
