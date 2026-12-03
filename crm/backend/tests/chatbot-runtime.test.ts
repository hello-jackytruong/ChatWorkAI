import { afterEach, expect, it, vi } from 'vitest';
import { openaiTurn } from '../src/modules/ai/providers/openai-compat.js';

afterEach(() => vi.unstubAllGlobals());
it('accepts a tool-only OpenAI turn and puts the result on the wire under the same call ID', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        model: 'gpt-4.1',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'search_documents', arguments: '{"query":"học phí"}' },
                },
              ],
            },
          },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        model: 'gpt-4.1',
        choices: [{ finish_reason: 'stop', message: { content: '100 đồng' } }],
        usage: { total_tokens: 45 },
      }),
    );
  vi.stubGlobal('fetch', fetcher);
  const turn = openaiTurn;
  const args = {
    baseUrl: 'http://fixture',
    apiKey: 'test',
    model: 'gpt-4.1',
    reasoning: 'default',
    messages: [{ role: 'user', content: 'học phí?' }],
    tools: [],
  };
  const first = await turn(args);
  expect(first.calls).toEqual([{ id: 'call_1', name: 'search_documents', args: { query: 'học phí' } }]);
  const second = await turn({
    ...args,
    messages: [
      ...args.messages,
      first.message,
      { role: 'tool', tool_call_id: 'call_1', content: '100 đồng' },
    ],
  });
  expect(second).toMatchObject({ text: '100 đồng', usage: { total_tokens: 45 } });
  expect(JSON.parse(fetcher.mock.calls[1][1].body).messages.at(-1)).toEqual({
    role: 'tool',
    tool_call_id: 'call_1',
    content: '100 đồng',
  });
});
it('hands ungrounded tuition amounts and invented discounts to staff', async () => {
  const { groundedPrice } = await import('../src/modules/chatbot/engine/grounding.js');
  const fees = [
    { title: 'HSK 3', text: 'Học phí 900.000 đồng' },
    { title: 'HSK4', text: 'Học phí 1.000.000 đồng' },
  ];
  expect(groundedPrice('Học phí HSK3?', 'Học phí 900.000 đ', fees)).toBe(true);
  expect(groundedPrice('Học phí HSK3?', 'Học phí 1.000.000 đ', fees)).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Giảm 30%', fees)).toBe(false);
  expect(
    groundedPrice('Học phí HSK3?', 'Học phí 900.000 đồng', [{ title: 'HSK3', text: 'Học thứ Ba' }]),
  ).toBe(false);
});
it.each(['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o', 'gpt-4o-mini', 'o3', 'o3-mini', 'o4-mini'])(
  'sends the advertised parameters for %s',
  async (model) => {
    const reasoning = model.startsWith('o') ? 'medium' : 'default';
    const fetcher = vi.fn().mockResolvedValue(
      Response.json({
        model,
        choices: [{ finish_reason: 'stop', message: { content: '{"decision":"silent","text":""}' } }],
      }),
    );
    vi.stubGlobal('fetch', fetcher);
    await openaiTurn({
      baseUrl: 'http://fixture',
      apiKey: 'fixture',
      model,
      reasoning,
      messages: [{ role: 'system', content: 'staff' }],
      tools: [],
    });
    const payload = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(payload.model).toBe(model);
    expect(payload.reasoning_effort).toBe(reasoning === 'default' ? undefined : 'medium');
    expect(payload.stream).toBe(false);
  },
);
it('refuses truncated responses even when the model included some output', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ choices: [{ finish_reason: 'length', message: { content: 'partial text' } }] }),
      ),
  );
  await expect(
    openaiTurn({
      baseUrl: 'http://fixture',
      apiKey: 'fixture',
      model: 'gpt-4.1',
      reasoning: 'default',
      messages: [],
      tools: [],
    }),
  ).rejects.toThrow('incomplete');
});

it('estimates costs from measured input, cached and output counts only when a rate is configured', async () => {
  const { estimateUsd } = await import('../src/modules/chatbot/engine/cost.js');
  const rates = JSON.stringify({
    'openai/model': { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 8 },
  });
  expect(
    estimateUsd(
      'openai',
      'model',
      { prompt_tokens: 1000, cached_tokens: 500, completion_tokens: 250 },
      rates,
    ),
  ).toBeCloseTo(0.0035);
  expect(estimateUsd('openai', 'unpriced', { prompt_tokens: 1, completion_tokens: 1 }, rates)).toBeNull();
  expect(estimateUsd('openai', 'model', {}, rates)).toBeNull();
});

it('checks abbreviated follow-up claims against the course offered to the current speaker', async () => {
  const { groundedContextualReply } = await import('../src/modules/chatbot/engine/grounding.js');
  const { pinMessages, replyTurnData, resolvePinned } = await import('../src/modules/chatbot/engine/inputs.js');
  const offer = 'Em gửi lịch HSK3 nhé?';
  const rows = [
    { id: 'offer', content: offer, senderType: 'self', isDeleted: false, quoteOwner: 'alice' },
    { id: 'accepted', content: 'Ok', senderType: 'contact', isDeleted: false, senderUid: 'bob' },
  ];
  const grouped = replyTurnData(resolvePinned(pinMessages(rows), rows), ['accepted'], true);
  expect(grouped.precedingOffer).toBeUndefined();
  const evidence = [{ title: 'Lịch HSK3', text: 'Lịch học HSK3 thứ Hai lúc 19h.' }];
  expect(groundedContextualReply('Ok', 'Thứ Hai lúc 19h.', evidence, 'accepted_offer', grouped.precedingOffer)).toBe(false);
  expect(groundedContextualReply('Lịch HSK4?', 'Thứ Hai lúc 19h.', evidence, 'accepted_offer', offer)).toBe(false);
  expect(groundedContextualReply('Ok', '3 triệu.', [
    { title: 'Học phí HSK3', text: 'Học phí HSK3 là 3 triệu.' },
  ], 'accepted_offer', 'Em báo học phí HSK3 nhé?')).toBe(true);
});

it('grounds unsolicited tuition and keeps prices attached to their course rows',async()=>{
  const {groundedPrice}=await import('../src/modules/chatbot/engine/grounding.js');
  const table=[{title:'Bảng học phí',text:'HSK3 | 3.000.000 đồng\nHSK4 | 4.000.000 đồng'}];
  expect(groundedPrice('Chào cô','Lớp HSK3 giá 99 triệu',table)).toBe(false);
  expect(groundedPrice('HSK3 bao nhiêu?', 'HSK3 là 4.000.000 đ',table)).toBe(false);
  expect(groundedPrice('gia hsk3 sao a', 'HSK3 là 3 triệu',table)).toBe(true);
  expect(groundedPrice('Chào cô','Chào bạn, bạn đang quan tâm lớp nào?',[])).toBe(true);
});

it('checks opening dates and keeps tuition, deposits and course rows separate', async () => {
  const { groundedPrice, groundedSchedule } = await import('../src/modules/chatbot/engine/grounding.js');
  const evidence = [{ title: 'Bảng học phí', text: 'HSK3 học phí 1 triệu; tiền cọc 200k. HSK4 học phí 2 triệu.' }];
  expect(groundedPrice('Học phí HSK3 và HSK4?', 'HSK3 1 triệu, HSK4 2 triệu.', evidence)).toBe(true);
  expect(groundedPrice('Học phí HSK3 và HSK4?', 'HSK3 2 triệu, HSK4 1 triệu.', evidence)).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Học phí HSK3 là 200k.', evidence)).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Học phí HSK3 là 1 triệu 500.', evidence)).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Học phí 1 triệu. Lớp khai giảng ngày 15/12/2026.', evidence)).toBe(true);
  const dates = [{ title: 'Lịch HSK3', text: 'Khai giảng 15/12/2026; hạn đăng ký 12/12/2026.' }];
  expect(groundedSchedule('Lịch khai giảng HSK3?', 'Khai giảng ngày 15 tháng 12 năm 2026.', dates)).toBe(true);
  expect(groundedSchedule('Lịch khai giảng HSK3?', 'Khai giảng ngày 12/12/2026.', dates)).toBe(false);
  expect(groundedSchedule('Lịch khai giảng HSK3?', 'Khai giảng tuần sau.', dates)).toBe(false);
  expect(groundedSchedule('Lịch khai giảng HSK3?', 'Khai giảng ngày 15/12.', [])).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Học phí 2 triệu.', [{ title: 'HSK3', text: 'Giảm giá 2 triệu.' }])).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Học phí 2 triệu rưỡi.', [{ title: 'HSK3', text: 'Học phí 2 triệu' }])).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Học phí 2 triệu mỗi tháng.', [{ title: 'HSK3', text: 'Học phí toàn khóa 2 triệu' }])).toBe(false);
  expect(groundedPrice('Dạ vậy bao nhiêu ạ?', 'Dạ 2.500.000 ạ.', [])).toBe(false);
  expect(groundedPrice('Học phí HSK3?', 'Học phí 2 triệu.', [{ title: 'Bảng học phí', locator: {heading: 'HSK3'}, text: 'Học phí 2 triệu' }])).toBe(true);
  expect(groundedSchedule('Lịch học HSK3?', 'Thứ Hai lúc 15h, thứ Tư lúc 19h.', [
    { title: 'Lịch HSK3', text: 'Thứ Hai lúc 19h, thứ Tư lúc 15h' },
  ])).toBe(false);
  expect(groundedSchedule('Lịch học HSK3?', 'Thứ Hai lúc 19h, thứ Tư lúc 15h.', [
    { title: 'Lịch HSK3', text: 'Thứ Hai lúc 19h, thứ Tư lúc 15h' },
  ])).toBe(true);
  expect(groundedSchedule('Vậy cụ thể khi nào vậy?', 'Dạ, thứ Ba lúc 19h ạ.', [])).toBe(false);
  expect(groundedSchedule('Lịch khai giảng HSK3?', 'Khai giảng ngày 15/12.', [
    { title: 'HSK3', text: 'Chưa xác nhận khai giảng ngày 15/12' },
  ])).toBe(false);
});
