import { describe, expect, it } from 'vitest';
import { defaultReplyBehavior, normalizeModelReply, normalizeOrderedModelReply, parseApprovedReplyPlan } from '../src/modules/chatbot/reply-behavior.js';

const media = { id: 'publication', assetId: 'asset', version: 'revision', kind: 'image' as const,
  name: 'Lịch HSK3', purpose: 'schedule', subject: 'hsk3', hash: 'hash' };
const behavior = { ...defaultReplyBehavior(), allowClosingSilence: false };
const reply = { decision: 'reply', reason: 'answered', messages: [], reaction: null, media: [{ id: media.id }] };

it('allows a verified media-only reply independently of closing silence', () => {
  const value = normalizeModelReply(reply, behavior, new Map(), new Map([[media.id, media]]));
  expect(value).toMatchObject({ decision: 'reply', replyPlan: { version: 2, messages: [], media: [media] } });
});

it('rejects an unknown candidate and unverified resend', () => {
  expect(normalizeModelReply(reply, behavior, new Map(), new Map()).decision).toBe('needs_staff');
  expect(normalizeModelReply({ ...reply, media: [{ id: media.id, resend: true }] },
    behavior, new Map(), new Map([[media.id, media]])).decision).toBe('needs_staff');
});

it('requires a version-aware approval and binds selected IDs to the original immutable snapshot', () => {
  const original = { version: 2 as const, messages: ['Lịch học đây.'], reaction: null, media: [media] };
  expect(() => parseApprovedReplyPlan({ version: 1, messages: ['ok'], reaction: null }, behavior, new Set(), original)).toThrow();
  expect(() => parseApprovedReplyPlan({ ...original, media: [{ id: 'other' }] }, behavior, new Set(), original)).toThrow();
  expect(parseApprovedReplyPlan({ ...original, media: [{ id: media.id }] }, behavior, new Set(), original)).toEqual(original);
});

it('suppresses duplicate content and purpose but keeps a different branch and verified resend available', async () => {
  const { mediaBlocked } = await import('../src/modules/chatbot/media-dedup.js');
  const original = { ...media, scopeKey: 'hsk3/an-lac' };
  const blocks = [{ item: original, status: 'accepted', recent: true, triggerIds: ['original'] }];
  expect(mediaBlocked(original, blocks, ['new'])).toBe(true);
  expect(mediaBlocked({ ...original, hash: 'another', assetId: 'new-file' }, blocks, ['new'])).toBe(true);
  expect(mediaBlocked({ ...original, hash: 'another', assetId: 'new-file', scopeKey: 'hsk3/da-nang' }, blocks, ['new'])).toBe(false);
  expect(mediaBlocked({ ...original, resend: true }, blocks, ['new'])).toBe(false);
  expect(mediaBlocked({ ...original, resend: true }, blocks, ['original'])).toBe(true);
  expect(mediaBlocked({ ...original, resend: true }, [{ ...blocks[0], status: 'unknown' }], ['new'])).toBe(true);
});

it('keeps preview order consistent with the album-then-files dispatch', () => {
  const file = { ...media, id: 'file', assetId: 'pdf', hash: 'file-hash', kind: 'file' as const };
  const value = normalizeModelReply({ ...reply, media: [{ id: file.id }, { id: media.id }] },
    behavior, new Map(), new Map([[media.id, media], [file.id, file]]));
  expect(value.replyPlan.media?.map(item => item.kind)).toEqual(['image', 'file']);
});

it('distinguishes a persistent text-only instruction from a clear request to resume attachments', async () => {
  const { mediaPreference } = await import('../src/modules/chatbot/media-preference.js');
  expect(mediaPreference('Mình chỉ muốn nhận chữ thôi.')).toBe(true);
  expect(mediaPreference('Chỉ nhắn bằng chữ thôi nhé.')).toBe(true);
  expect(mediaPreference('Không cần gửi ảnh, cảm ơn.')).toBe(true);
  expect(mediaPreference('Cho em xem ảnh lịch với.')).toBe(false);
});

describe('ordered replies', () => {
  const cfg = { ...behavior, splitMode: 'contextual' as const, maxMessages: 3 };
  const image = { ...media, group: 'album', requiredTogether: true };
  const second = { ...image, assetId: 'other', hash: 'other-hash' };
  const file = { ...media, id: 'file', assetId: 'pdf', hash: 'file-hash', kind: 'file' as const };
  const candidates = new Map([['a', image], ['b', second], ['p', file]]);
  const plan = { decision: 'reply', reason: 'answered', actions: [
    { ref: 'intro', type: 'text', text: 'Hai ảnh minh họa lớp học.', relatedMedia: ['album'] },
    { ref: 'album', type: 'album', items: [{ id: 'a' }, { id: 'b' }] },
    { ref: 'after', type: 'text', text: 'Ảnh thứ hai minh họa phần thực hành.', relatedMedia: ['album'], afterDelivery: true },
    { ref: 'pdf-intro', type: 'text', text: 'PDF có chương trình chi tiết.', relatedMedia: ['pdf'] },
    { ref: 'pdf', type: 'file', items: [{ id: 'p' }] },
  ] };
  const normalize = (input: unknown, allowAttachmentOnly = false) =>
    normalizeOrderedModelReply(input, cfg, new Map(), candidates, allowAttachmentOnly);

  it('keeps interleaved text and media, with projections compatible with previous readers', () => {
    const value = normalize(plan);
    expect(value, JSON.stringify(value)).toMatchObject({ decision: "reply", replyPlan: {
      version: 3, actions: plan.actions.map(({ ref, type }) => ({ ref, type })), media: [image, second, file],
    } });
  });

  it('rejects fabricated refs, reversed or incomplete required albums, and invalid dependencies', () => {
    for (const actions of [
      [{ ...plan.actions[0], relatedMedia: ['absent'] }, ...plan.actions.slice(1)],
      [{ ...plan.actions[0], afterDelivery: true }, ...plan.actions.slice(1)],
      [plan.actions[0], { ...plan.actions[1], items: [{ id: 'b' }, { id: 'a' }] }, ...plan.actions.slice(2)],
      [plan.actions[0], { ...plan.actions[1], items: [{ id: 'a' }] }, ...plan.actions.slice(2)],
      [plan.actions[0], { ...plan.actions[1], items: [{ id: 'a' }, { id: 'fake' }] }, ...plan.actions.slice(2)],
      [...plan.actions, { ref: 'intro', type: 'reaction', kind: 'heart', target: 'fake' }],
    ]) expect(normalize({ ...plan, actions }).decision).toBe('needs_staff');
  });

  it('requires useful accompanying copy unless an attachment-only request was verified', () => {
    const bare = { ...plan, attachmentOnly: true, actions: [plan.actions[4]] };
    expect(normalize(bare).decision).toBe('needs_staff');
    expect(normalize(bare, true)).toMatchObject({ decision: 'reply', replyPlan: { version: 3, messages: [] } });
    expect(normalize({ ...plan, actions: [plan.actions[3], plan.actions[1], plan.actions[4]] }).decision)
      .toBe('needs_staff');
  });

  it('allows edits and removal in original order without a dangling dependency', () => {
    const original = normalize(plan).replyPlan;
    const approve = (actions: unknown[]) =>
      parseApprovedReplyPlan({ version: 3, actions }, cfg, new Set(), original);
    expect(() => approve([{ ref: 'after', text: 'Đã gửi đủ.' }, { ref: 'pdf' }])).toThrow();
    expect(() => approve([{ ref: 'pdf' }, { ref: 'pdf-intro' }])).toThrow();
    expect(approve([{ ref: 'pdf-intro', text: 'Chương trình trong PDF.' }, { ref: 'pdf' }]))
      .toMatchObject({ version: 3, messages: ['Chương trình trong PDF.'], media: [file] });
  });

  it('requires an after-delivery dependency for claims that this turn has already sent the file', () => {
    const sent = { ...plan.actions[3], text: 'Em đã gửi file PDF cho chị rồi ạ.' };
    expect(normalize({ ...plan, actions: [sent, plan.actions[4]] }).decision).toBe('needs_staff');
    expect(normalize({ ...plan, actions: [{ ref: 'sent', type: 'text', text: 'Em đã gửi file rồi ạ.' }] }).decision)
      .toBe('needs_staff');
    expect(normalize({ ...plan, actions: [plan.actions[4], { ...sent, afterDelivery: true }] }).decision).toBe('reply');
  });

  it('keeps a required mixed publication complete across the image and file actions', () => {
    const mixed = new Map([
      ['a', image], ['b', second],
      ['p', { ...file, id: image.id, group: image.group, requiredTogether: true }],
    ]);
    const result = normalizeOrderedModelReply(plan, cfg, new Map(), mixed);
    expect(result.replyPlan).toMatchObject({ version: 3, media: [{ assetId: 'asset' }, { assetId: 'other' }, { assetId: 'pdf' }] });
  });
});
