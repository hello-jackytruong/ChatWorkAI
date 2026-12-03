import { describe, expect, it } from 'vitest';
import { aliasErrors, defaultReplyBehavior, displayPrompt, editPrompt } from './chatbot-reply-behavior';

const aliases = { ...defaultReplyBehavior().aliases, heart: '[YÊU]' };

describe('editing shared assistant rules', () => {
  it('preserves literal labels in old prompts when another part changes', () => {
    const stored = '[YÊU] viết trong ví dụ cũ. {{reply.like}}';
    const edited = displayPrompt(stored, aliases) + ' Kết lời [YÊU]';
    expect(editPrompt(stored, edited, aliases)).toBe(stored + ' Kết lời {{reply.heart}}');
  });
  it('accepts copy/paste and the final character of a typed alias, preserving the surrounding text', () => {
    expect(editPrompt('Gõ [YÊU', 'Gõ [YÊU]', aliases)).toBe('Gõ {{reply.heart}}');
    expect(editPrompt('{{reply.heart}}', '[YÊUX]', aliases)).toBe('[YÊUX]');
    expect(editPrompt('Trước và sau', 'Trước [yêu] và sau', aliases)).toBe('Trước {{reply.heart}} và sau');
    expect(editPrompt('{{reply.heart}}{{reply.split}}', '[YÊU] và [TACH_TIN]', aliases)).toBe(
      '{{reply.heart}} và {{reply.split}}',
    );
  });
  it.each(['', 'A', '[[A]]', '[a\nb]', '[a]\u2028', '[  ]', '[a?]', '[TIM]'])(
    'validates bounded and unique bot aliases: %s',
    (value) => {
      expect(aliasErrors({ ...defaultReplyBehavior().aliases, silent: value }).silent).toBeDefined();
    },
  );
});

it('anchors a pasted token at the cursor when it matches an adjacent literal in a legacy rule', () => {
  expect(editPrompt('[YÊU] ví dụ', '[YÊU][YÊU] ví dụ', aliases, { start: 0, end: 0 })).toBe(
    '{{reply.heart}}[YÊU] ví dụ',
  );
});
