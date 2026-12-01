import { describe, expect, it, vi } from 'vitest';
import type { Message } from './use-chat';
import { reconcileMessages, recoverMessagePages } from './chat-message-recovery';

function message(id: string, fields: Partial<Message> = {}): Message {
  return {
    id, content: 'initial', contentType: 'text', senderType: 'contact', senderName: null,
    sentAt: '2026-12-01T00:00:00Z', isDeleted: false, zaloMsgId: id,
    albumIndex: null, albumKey: null, albumTotal: null, ...fields,
  };
}

describe('chat replay from persisted messages', () => {
  it('crosses multiple pages without fetching history before the known overlap', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ messages: [message('4'), message('5')], nextBeforeMessageId: '4' })
      .mockResolvedValueOnce({ messages: [message('2'), message('3')], nextBeforeMessageId: '2' })
      .mockResolvedValueOnce({ messages: [message('known'), message('1')], nextBeforeMessageId: 'known' });
    const items = await recoverMessagePages(fetchPage, new Set(['known']));
    expect(fetchPage.mock.calls).toEqual([[undefined], ['4'], ['2']]);
    expect(items.map(item => item.id)).toEqual(['4', '5', '2', '3', 'known', '1']);
  });

  it('distinguishes an empty loaded thread from its initial load', async () => {
    const fetchPage = vi.fn(async (before?: string) => before
      ? { messages: [message('first')], nextBeforeMessageId: null }
      : { messages: [message('later')], nextBeforeMessageId: 'later' });
    expect((await recoverMessagePages(fetchPage, undefined)).map(item => item.id)).toEqual(['later']);
    expect((await recoverMessagePages(fetchPage, new Set())).map(item => item.id)).toEqual(['later', 'first']);
  });

  it('stops requests when a thread change aborts recovery', async () => {
    const controller = new AbortController();
    const fetchPage = vi.fn(async () => {
      controller.abort();
      return { messages: [message('x')], nextBeforeMessageId: 'x' };
    });
    await expect(recoverMessagePages(fetchPage, new Set(), controller.signal)).rejects.toThrow();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('keeps live edits, recalls, receipts and reactions that arrive during the HTTP fetch', () => {
    const original = message('a');
    const live = {
      ...original, content: 'edited', editedAt: '2026-12-01T00:00:30Z', isDeleted: true, seenAt: '2026-12-01T00:01:00Z',
      reactions: [{ emoji: '👍', count: 1, reacted: false }],
    };
    const unread = message('b');
    const liveOnly = message('c');
    const merged = reconcileMessages(
      [{ ...original, senderName: 'Server Name' }, unread, { ...original, senderName: 'Server Name' }],
      [live, liveOnly],
      new Map([['a', original]]),
    );
    expect(merged).toEqual([{ ...live, senderName: 'Server Name' }, unread, liveOnly]);
  });

  it('does not replace a newer persisted edit or receipt with an earlier event', () => {
    const original = message('a');
    const live = { ...original, content: 'first edit', editedAt: '2026-12-01T00:01:00Z', seenAt: '2026-12-01T00:01:00Z' };
    const fresh = { ...original, content: 'second edit', editedAt: '2026-12-01T00:02:00Z', seenAt: '2026-12-01T00:02:00Z' };
    expect(reconcileMessages([fresh], [live], new Map([['a', original]]))).toEqual([fresh]);
  });

  it('honors a redacted response even when a live edit changed protected fields', () => {
    const original = message('a', { content: 'original' });
    const redacted = { ...original, content: '', redacted: true };
    expect(reconcileMessages(
      [redacted], [{ ...original, content: 'private edit' }], new Map([['a', original]]),
    )).toEqual([redacted]);
  });
});
