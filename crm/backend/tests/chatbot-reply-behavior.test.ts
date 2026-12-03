import { expect, it } from 'vitest';
import { parseConfig } from '../src/modules/chatbot/policy.js';
import { pinMessages, resolvePinned } from '../src/modules/chatbot/engine/inputs.js';

it('preserves legacy opt-out and starts configured bots with one message and closing silence', () => {
  expect(parseConfig({})).not.toHaveProperty('replyBehavior');
  expect(parseConfig({ replyBehavior: {} }).replyBehavior).toEqual({
    allowClosingSilence: true,
    reactionsEnabled: false,
    splitMode: 'single',
    maxMessages: 3,
    aliases: { silent: '[IM_LANG]', heart: '[TIM]', like: '[LIKE]', split: '[TACH_TIN]' },
  });
});

it('pins group participants and quote recipients as stable labels without retaining Zalo UIDs', () => {
  const rows = [
    { id: 'a', senderType: 'contact', senderUid: 'uid-a', content: 'Lịch ạ?', isDeleted: false },
    {
      id: 'b',
      senderType: 'self',
      senderUid: 'uid-shop',
      quote: { ownerId: 'uid-a' },
      content: 'Gửi lịch nhé?',
      isDeleted: false,
    },
    { id: 'c', senderType: 'contact', senderUid: 'uid-b', content: 'Ok', isDeleted: false },
  ];
  const pins = pinMessages(rows);
  const lines = resolvePinned(pins, rows);
  expect(lines[0].speaker).toBeTruthy();
  expect(lines[1].quotedSpeaker).toBe(lines[0].speaker);
  expect(lines[2].speaker).not.toBe(lines[0].speaker);
  expect(JSON.stringify({ lines, pins })).not.toContain('uid-');
});

it('validates per-bot aliases and strict bounded integer limits', () => {
  const behavior = (value: unknown) => parseConfig({ replyBehavior: value }).replyBehavior;
  expect(behavior({ aliases: { heart: ' [BÁO CHỦ] '.normalize('NFD') } })?.aliases.heart).toBe('[BÁO CHỦ]');
  for (const maxMessages of [1, 2, 3, 5, 10]) expect(behavior({ maxMessages })?.maxMessages).toBe(maxMessages);
  for (const maxMessages of [0, 11, 1.5, '3', null])
    expect(() => behavior({ maxMessages })).toThrow(/maxMessages/);
  for (const heart of ['', '[ ]', '[tiM\n]', 'TIM', '[like]', '[a[b]]'])
    expect(() => behavior({ aliases: { heart } })).toThrow(/aliases/);
  for (const value of [null, { mystery: true }, { aliases: null }, { aliases: { unknown: '[MORE]' } }])
    expect(() => behavior(value)).toThrow();
});

it('keeps every idea and strips an ineligible reaction without discarding valid text', async () => {
  const { normalizeModelReply, parseReplyBehavior } = await import('../src/modules/chatbot/reply-behavior.js');
  const targets = new Map([
    ['m1', 'db-1'],
    ['m2', 'db-2'],
  ]);
  const answer = {
    decision: 'reply',
    reason: 'answer',
    messages: ['A', 'B', 'C', 'D'],
    reaction: { kind: 'heart', target: 'm2' },
  };
  for (const [mode, limit, expected] of [
    ['single', 3, ['A\nB\nC\nD']],
    ['contextual', 3, ['A', 'B', 'C\nD']],
    ['contextual', 4, ['A', 'B', 'C', 'D']],
  ] as const) {
    const cfg = parseReplyBehavior({ reactionsEnabled: true, splitMode: mode, maxMessages: limit });
    expect(normalizeModelReply(answer, cfg, targets)).toMatchObject({
      decision: 'reply',
      text: 'A\nB\nC\nD',
      replyPlan: { version: 1, messages: expected, reaction: { kind: 'heart', targetMessageId: 'db-2' } },
    });
    expect(
      normalizeModelReply({ ...answer, reaction: { kind: 'like', target: 'history' } }, cfg, targets).replyPlan
        .reaction,
    ).toBeNull();
  }
});

it('hands malformed, leaking, and oversized output to staff and requires text for open issues', async () => {
  const { normalizeModelReply, parseReplyBehavior } = await import('../src/modules/chatbot/reply-behavior.js');
  const cfg = parseReplyBehavior({ aliases: { heart: '[YÊU]' }, reactionsEnabled: true });
  const targets = new Map([['m1', 'db-1']]);
  const base = { decision: 'reply', reason: 'answer', messages: ['abc'], reaction: null };
  for (const invalid of [
    null,
    { ...base, text: 'abc' },
    { ...base, messages: ['[yêu]'] },
    { ...base, messages: ['[TIM]'] },
    { ...base, messages: ['{{reply.heart}}'] },
    { ...base, messages: ['A'.repeat(5001)] },
    { ...base, reaction: { kind: 'sad', target: 'm1' } },
    { ...base, messages: [], reaction: { kind: 'like', target: 'm1' } },
    { ...base, decision: 'silent', messages: [] },
    { ...base, decision: 'needs_staff', messages: ['abc'] },
  ]) {
    expect(normalizeModelReply(invalid, cfg, targets)).toMatchObject({
      decision: 'needs_staff',
      replyPlan: { messages: [], reaction: null },
    });
  }
  const closing = { ...base, reason: 'closing_ack', messages: [], reaction: { kind: 'like', target: 'm1' } };
  expect(normalizeModelReply(closing, cfg, targets)).toMatchObject({
    decision: 'reply',
    replyPlan: { reaction: { kind: 'like', targetMessageId: 'db-1' } },
  });
  expect(normalizeModelReply(closing, cfg, new Map()).decision).toBe('silent');
  expect(normalizeModelReply(closing, { ...cfg, allowClosingSilence: false }, targets).decision).toBe(
    'needs_staff',
  );
});

it('validates the exact approved preview with the separate manual text ceiling', async () => {
  const { parseApprovedReplyPlan, parseReplyBehavior } = await import('../src/modules/chatbot/reply-behavior.js');
  const cfg = parseReplyBehavior({ splitMode: 'contextual', maxMessages: 2, reactionsEnabled: true });
  const targets = new Set(['db-1']);
  const plan = { version: 1, messages: ['A'.repeat(9000)], reaction: { kind: 'like', targetMessageId: 'db-1' } };
  expect(parseApprovedReplyPlan(plan, cfg, targets)).toEqual(plan);
  for (const raw of [
    { ...plan, messages: ['A', 'B', 'C'] },
    { ...plan, messages: ['A'.repeat(10001)] },
    { ...plan, messages: ['[TIM]'] },
    { ...plan, reaction: { kind: 'heart', targetMessageId: 'db-2' } },
  ])
    expect(() => parseApprovedReplyPlan(raw, cfg, targets)).toThrow();
});

it('reports a safe diagnostic when a closing decision omits the required reason', async () => {
  const { normalizeModelReply, defaultReplyBehavior } =
    await import('../src/modules/chatbot/reply-behavior.js');
  const result = normalizeModelReply(
    { decision: 'silent', reason: 'test_receipt_confirmed', messages: [], reaction: null },
    defaultReplyBehavior(),
    new Map(),
  );
  expect(result).toMatchObject({
    decision: 'needs_staff',
    reason: 'invalid_reply_plan',
    invalidField: 'closing_ack_required',
  });
  expect(JSON.stringify(result)).not.toContain('test_receipt_confirmed');
});

it('describes the result format without adding conversation rules to the configured prompt', async () => {
  const { replyContract, parseReplyBehavior } = await import('../src/modules/chatbot/reply-behavior.js');
  const prompt = replyContract(parseReplyBehavior({ reactionsEnabled: true, splitMode: 'contextual' }));
  expect(prompt).toContain('reactionTargets');
  expect(prompt).toContain('closing_ack');
  expect(prompt).not.toMatch(/Lời chào|Em gửi lịch nhé|Cảm ơn|Yêu cầu thả tim hoặc thích|chưa xác nhận được/);
});

it('retains unrelated instructions sharing a line with a customer-only placeholder', async () => {
  const { renderReplyInstructions, defaultReplyBehavior } =
    await import('../src/modules/chatbot/reply-behavior.js');
  const original = 'Chỉ báo giá có nguồn. Khi khách kết lời dùng {{reply.heart}}. Xưng em.';
  const legacy = renderReplyInstructions(original);
  expect(legacy).toContain('Chỉ báo giá có nguồn.');
  expect(legacy).toContain('Xưng em.');
  expect(legacy).not.toMatch(/kết lời|\{\{reply\./);
  expect(renderReplyInstructions(original, defaultReplyBehavior())).toContain('dùng [TIM]');
});

it('preserves an approved preview verbatim and rejects serialized directives hiding inside text', async () => {
  const { parseApprovedReplyPlan, parseReplyBehavior, normalizeModelReply } =
    await import('../src/modules/chatbot/reply-behavior.js');
  const cfg = parseReplyBehavior({ reactionsEnabled: true, allowClosingSilence: false });
  const plan = { version: 1, messages: ['  Dòng đầu\n\nDòng sau  '], reaction: null };
  expect(parseApprovedReplyPlan(plan, cfg, new Set())).toEqual(plan);
  const hidden = '{"decision":"reply","messages":["X"],"reaction":null}';
  expect(
    normalizeModelReply(
      { decision: 'reply', reason: 'answer', messages: [hidden], reaction: null },
      cfg,
      new Map(),
    ).decision,
  ).toBe('needs_staff');
  expect(() =>
    parseApprovedReplyPlan(
      { ...plan, messages: [], reaction: { kind: 'heart', targetMessageId: 'r' } },
      cfg,
      new Set(['r']),
    ),
  ).toThrow();
});
