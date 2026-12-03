import { describe, expect, it } from 'vitest';
import { groundedContextualReply } from '../src/modules/chatbot/engine/grounding.js';
import { replyTurnData, type resolvePinned } from '../src/modules/chatbot/engine/inputs.js';
import { mediaTurnFacts, prepareMediaAnswer, selectTurnMedia, validateOrderedMediaIntent } from '../src/modules/chatbot/engine/media-selection.js';
import type { MediaCandidate } from '../src/modules/chatbot/catalog/media.js';

describe('media-aware grounding', () => {
  const scope = { subjects: ['HSK3'], campuses: ['An Lạc'], terms: ['Kỳ 2'], variants: [] };
  const schedule = { purpose: 'schedule', subject: 'HSK3', campus: 'An Lạc', term: 'Kỳ 2' };
  const wrongCampus = [{ title: 'HSK3 — Đà Nẵng — Kỳ 2', text: 'Học phí 3 triệu' }];

  it('rejects a price assigned to another campus, even beside a valid schedule image', () => {
    expect(groundedContextualReply('Học phí HSK3 An Lạc kỳ 2', 'Học phí 3 triệu',
      wrongCampus, 'generated', undefined, { scope, media: [schedule] })).toBe(false);
  });

  it('accepts a schedule without text when the attachment covers the authorized scope', () => {
    expect(groundedContextualReply('Xin lịch học HSK3 An Lạc kỳ 2', '', [], 'generated', undefined,
      { scope, media: [schedule] })).toBe(true);
  });

  it('rejects a different term mentioned by the reply even if its value exists in the correct source', () => {
    const hits = [{ title: 'HSK3 — An Lạc — Kỳ 2', text: 'Lịch học ngày 10/06' }];
    expect(groundedContextualReply('Xin lịch học HSK3 An Lạc kỳ 2', 'Lịch học kỳ 3 ngày 10/06', hits,
      'generated', undefined, { scope, media: [schedule], vocabulary: { ...scope, terms: ['Kỳ 2', 'Kỳ 3'] } })).toBe(false);
  });

  it('keeps another question open when the selected schedule only covers dates', () => {
    expect(groundedContextualReply('Học phí HSK3 An Lạc kỳ 2 và xin lịch học', '', [], 'generated', undefined,
      { scope, media: [schedule] })).toBe(false);
  });
});

describe('ordered media intent', () => {
  const pilot = { ...publication('pilot', 'An Lạc'), subject: 'Pilot Hoa Đào', aliases: ['Hoa Dao Pilot'],
    purpose: 'file', term: null, items: [
      { ...publication('pilot', 'An Lạc').items[0], kind: 'file' as const, filename: 'pilot.pdf' },
    ] };
  const other = { ...pilot, id: 'other', campus: 'Đà Nẵng' };
  const turn = (lines: ReturnType<typeof resolvePinned>, ids: string[], group = false) => replyTurnData(lines, ids, group);
  const trigger = line('new', 'Hoa Dao Pilot An Lac');
  const pending = {
    source: { id: 'initial', hash: 'source-digest', content: 'File PDF', speaker: 'p1' },
    question: { id: 'question', hash: 'question-digest', content: 'Chị muốn tài liệu khóa nào?' },
    purpose: 'file' as const, mediaKind: 'file' as const, missing: ['subjects' as const],
  };

  it('offers scoped candidates before a keyword gate and resumes a delivered PDF clarification', () => {
    const value = selectTurnMedia([pilot, other], turn([line('chat', 'Cảm ơn em'), trigger], ['new']), [], ['new'],
      { eligible: true, pending });
    expect([...value.allowed.keys()]).toEqual(['pilot:image']);
    const approved = validateOrderedMediaIntent({ kind: 'continue', sourceRef: 'm1', contextRef: 'pending' },
      value, [{ id: 'pilot:image' }]);
    expect(approved).toMatchObject({ ok: true, state: { kind: 'continue', sourceId: 'new' },
      grounding: { attachmentRequested: true, scope: { subjects: ['Pilot Hoa Đào'], campuses: ['An Lạc'] } } });
    expect([...approved.permitted.keys()]).toEqual(['pilot:image']);
  });

  it('asks for dimensions missing from a duplicate course and rejects an invented or intervening ref', () => {
    const value = selectTurnMedia([pilot, other], turn([line('old', 'PDF', 'p2'), line('new', 'Pilot Hoa Đào')], ['new'], true),
      [], ['new'], { eligible: true, pending });
    const intent = { kind: 'continue', sourceRef: 'm1', contextRef: 'pending' };
    expect(validateOrderedMediaIntent(intent, value, [{ id: 'pilot:image' }])).toMatchObject({ ok: false });
    expect(validateOrderedMediaIntent({ ...intent, sourceRef: 'm2' }, value, [])).toMatchObject({ ok: false });
    expect(validateOrderedMediaIntent({ ...intent, contextRef: 'old' }, value, [])).toMatchObject({ ok: false });
    expect(validateOrderedMediaIntent(intent, value, [{ id: 'fabricated' }])).toMatchObject({ ok: false });
  });

  it('allows an exact resend for an authorized prior receipt and keeps discussion and pending sends text-only', () => {
    const item = selectTurnMedia([pilot], turn([line('old', 'File PDF Pilot Hoa Đào An Lạc')], ['old']), [], ['old'],
      { eligible: true }).allowed.get('pilot:image')!.item;
    const sent = [{ ref: 'sent1', items: [item], label: 'Pilot PDF' }];
    const blocks = [{ item, status: 'accepted', triggerIds: ['old'], recent: true }];
    const request = turn([line('new', 'Tệp vừa gửi mở không được')], ['new']);
    const value = selectTurnMedia([pilot], request, blocks, ['new'], { eligible: true, sent });
    const proposed = [{ id: 'pilot:image', resend: true }];
    const intent = { kind: 'resend', sourceRef: 'm1', contextRef: 'sent1' };
    expect(validateOrderedMediaIntent(intent, value, proposed)).toMatchObject({ ok: true });
    expect(validateOrderedMediaIntent({ ...intent, kind: 'discuss' }, value, proposed)).toMatchObject({ ok: false });
    expect(validateOrderedMediaIntent({ ...intent, kind: 'discuss' }, value, [])).toMatchObject({ ok: true });
    expect(validateOrderedMediaIntent(intent, value, [{ id: 'pilot:image' }])).toMatchObject({ ok: false });
    const unconfirmed = selectTurnMedia([pilot], request, [{ ...blocks[0], status: 'unknown' }], ['new'], { eligible: true, sent });
    expect(validateOrderedMediaIntent(intent, unconfirmed, proposed)).toMatchObject({ ok: false });
    const otherSpeaker = selectTurnMedia([pilot], request, blocks, ['new'], { eligible: true });
    expect(validateOrderedMediaIntent(intent, otherSpeaker, proposed)).toMatchObject({ ok: false });
  });

  it('applies text preference across turns and only accepts an explicit request linked to the current sender', () => {
    const value = selectTurnMedia([pilot], turn([line('new', 'Chị muốn xem PDF Pilot Hoa Đào An Lạc')], ['new']),
      [], ['new'], { eligible: true, preference: true });
    expect(validateOrderedMediaIntent(undefined, value, [{ id: 'pilot:image' }])).toMatchObject({ ok: false });
    expect(validateOrderedMediaIntent({ kind: 'text_only', sourceRef: 'm1' }, value, [])).toMatchObject({
      ok: true, state: { kind: 'text_only', sourceId: 'new' },
    });
    expect(validateOrderedMediaIntent({ kind: 'request', sourceRef: 'm1', purpose: 'file', mediaKind: 'file' },
      value, [{ id: 'pilot:image' }])).toMatchObject({ ok: true });
    const mixed = selectTurnMedia([pilot], turn([line('first', 'Ừ em cho chị xem thử', 'p2'), trigger], ['first', 'new'], true),
      [], ['first', 'new'], { eligible: true, preference: true });
    expect(validateOrderedMediaIntent({ kind: 'request', sourceRef: 'm1', purpose: 'file' }, mixed, [])).toMatchObject({ ok: false });
  });

  it('preserves a previously delivered mixed-publication album as one exact ordered action', () => {
    const photo = publication('photo', 'An Lạc');
    const second = { ...publication('otherphoto', 'An Lạc'), purpose: 'overview' as const };
    const initial = turn([line('first', 'Cho xem lịch và ảnh HSK3 An Lạc kỳ 2')], ['first']);
    const candidates = selectTurnMedia([photo, second], initial, [], ['first'], { eligible: true });
    const originals = [...candidates.allowed.values()].map(value => value.item);
    const recent = [{ ref: 'sent1', items: originals, label: 'Album HSK3' }];
    const current = turn([line('new', 'Cho chị coi lại hình lúc nãy')], ['new']);
    const currentSelection = selectTurnMedia([photo, second], current, [], ['new'], { eligible: true, sent: recent });
    const proposals = originals.map(item => ({ id: item.id + ':' + item.assetId, resend: true }));
    const intent = { kind: 'resend', sourceRef: 'm1', contextRef: 'sent1' };
    expect(validateOrderedMediaIntent(intent, currentSelection, proposals, [{ type: 'album', items: proposals }])).toMatchObject({ ok: true });
    const swapped = [...proposals].reverse();
    expect(validateOrderedMediaIntent(intent, currentSelection, swapped, [{ type: 'album', items: swapped }])).toMatchObject({ ok: false });
    expect(validateOrderedMediaIntent(intent, currentSelection, proposals,
      proposals.map(proposal => ({ type: 'image', items: [proposal] })))).toMatchObject({ ok: false });
  });

  it('uses only offered same-speaker history refs for scope and keeps proactive media accompanied by text', () => {
    const current = turn([line('known', 'Pilot Hoa Đào An Lạc'), line('intruder', 'Pilot Hoa Đào Đà Nẵng', 'p2'),
      line('new', 'Có gì để tìm hiểu thêm?')], ['new'], true);
    const intent = { kind: 'proactive', sourceRef: 'm1', scopeRef: 'h1', purpose: 'file' };
    const chosen = [{ id: 'pilot:image' }];
    const value = selectTurnMedia([pilot, other], current, [], ['new'], { eligible: true });
    expect(validateOrderedMediaIntent(intent, value, chosen)).toMatchObject({
      ok: true, grounding: { attachmentRequested: false, scope: { campuses: ['An Lạc'] } },
    });
    expect(validateOrderedMediaIntent({ ...intent, scopeRef: 'h2' }, value, chosen)).toMatchObject({ ok: false });
    const textOnly = selectTurnMedia([pilot, other], current, [], ['new'], { eligible: true, preference: true });
    expect(validateOrderedMediaIntent(intent, textOnly, chosen)).toMatchObject({ ok: false });
  });

  it('does not authorize part of a required publication when the proposed kind excludes another required item', () => {
    const mixed = { ...pilot, items: [{ ...pilot.items[0], required: true },
      { ...publication('photo', 'An Lạc').items[0], assetId: 'second', required: true }] };
    const current = turn([line('new', 'Cho em xin PDF Pilot Hoa Đào An Lạc')], ['new']);
    const value = selectTurnMedia([mixed], current, [], ['new'], { eligible: true });
    expect(validateOrderedMediaIntent({ kind: 'request', sourceRef: 'm1', purpose: 'file', mediaKind: 'file' },
      value, [{ id: 'pilot:image' }])).toMatchObject({ ok: false });
  });
});

const publication = (id: string, campus: string, term = 'Kỳ 2', aliases: string[] = []): MediaCandidate => ({
  id, name: 'Lịch ' + campus, revisionId: id + 'v1', revision: 1, accountId: null,
  subject: 'HSK3', aliases, campus, term, variant: null, purpose: 'schedule', audience: 'all',
  description: 'Lịch khóa HSK3', situation: 'Khi hỏi lịch', source: 'Lịch đào tạo', sourceVersion: '2026.2',
  items: [{ assetId: 'image', blobId: id + 'blob', originalHash: id + 'hash', contentHash: id + 'hash',
    kind: 'image', filename: id + '.png', mimeType: 'image/png', sizeBytes: 1024, position: 0,
    required: false, description: 'Lịch khóa HSK3' }],
});
const line = (id: string, content: string, speaker = 'p1', staff = false): ReturnType<typeof resolvePinned>[number] => ({
  id, content, speaker, senderType: staff ? 'self' : 'contact', canReact: false, quotedSpeaker: staff ? 'p1' : undefined,
});

describe('contextual media selection', () => {
  const anLac = publication('al', 'An Lạc', 'Kỳ 2', ['Hoa ngữ sơ cấp']);
  const daNang = publication('dn', 'Đà Nẵng');
  const termThree = publication('al3', 'An Lạc', 'Kỳ 3');

  it('updates the campus from the newest same-speaker follow-up, folds aliases and ignores another group member', () => {
    const turn = replyTurnData([
      line('a', 'Xin lich Hoa ngu so cap An Lac ky 2'), line('b', 'Xin lich HSK4 Đà Nẵng Kỳ 3', 'p2'),
      line('c', 'Còn Đà Nẵng kỳ 2?'),
    ], ['c'], true);
    const result = selectTurnMedia([anLac, daNang, termThree], turn, [], ['c']);
    expect([...result.allowed.keys()]).toEqual(['dn:image']);
    expect(result.evidence).toMatchObject({
      subjects: { id: 'a', speaker: 'p1', values: ['HSK3'] },
      campuses: { id: 'c', speaker: 'p1', values: ['Đà Nẵng'] },
      terms: { id: 'c', speaker: 'p1', values: ['Kỳ 2'] },
    });
    const unresolved = replyTurnData([...turn.mediaHistory.map(v => line(v.id, v.content)),
      line('c', 'Còn bên kia?')], ['c'], true);
    expect(selectTurnMedia([anLac, daNang, termThree], unresolved, [], ['c']).ambiguous).toBe(true);
  });

  it('retains both campus candidates for an explicit comparison in the same term', () => {
    const turn = replyTurnData([line('a', 'So sánh lịch HSK3 kỳ 2 của An Lạc và Đà Nẵng')],
      ['a'], true);
    const result = selectTurnMedia([anLac, daNang, termThree], turn, [], ['a']);
    expect([...result.allowed.keys()]).toEqual(['al:image', 'dn:image']);
  });

  it('separates a quoted staff offer from a closing acknowledgement', () => {
    const offer = line('offer', 'Em gửi lịch HSK3 An Lạc kỳ 2 nhé?', 'staff', true);
    const accept = line('accept', 'Ok');
    const offered = replyTurnData([offer, accept], ['accept'], true);
    expect([...selectTurnMedia([anLac], offered, [], ['accept']).allowed.keys()]).toEqual(['al:image']);
    expect(mediaTurnFacts(replyTurnData([accept], ['accept'], true)).offer).toBeUndefined();
    expect(mediaTurnFacts(replyTurnData([offer, line('b', 'Ok', 'p2')], ['b'], true)).offer).toBeUndefined();
  });

  it('honors only-text preference and permits a newer request to resend one matching delivered file', () => {
    const base = line('a', 'Lịch HSK3 An Lạc kỳ 2');
    const choice = line('b', 'Chỉ trả lời bằng chữ');
    const plain = replyTurnData([base, choice, line('c', 'Còn lịch HSK3?')], ['c'], true);
    expect([...selectTurnMedia([anLac], plain, [], ['c']).allowed]).toEqual([]);

    const prior = selectTurnMedia([anLac], replyTurnData([base], ['a'], true), [], ['a']).allowed.get('al:image')!.item;
    const later = replyTurnData([base, choice, line('c', 'Gửi lại ảnh lịch đó')], ['c'], true);
    const blocks = [{ item: prior, status: 'accepted', recent: true, triggerIds: ['a'] }];
    const allowed = selectTurnMedia([anLac, daNang], later, blocks, ['c']);
    expect([...allowed.allowed.keys()]).toEqual(['al:image']);
    expect(allowed.allowed.get('al:image')).toMatchObject({ item: { resend: true }, mustResend: true });
    expect(prepareMediaAnswer({ media: [{ id: 'al:image' }] }, allowed).dropped).toEqual(['resend_required']);
    expect([...selectTurnMedia([anLac], later, [{ ...blocks[0], status: 'unknown' }], ['c']).allowed]).toEqual([]);
  });

  it('drops optional wrong-scope selections, orders eligible required images and preserves fabricated IDs for rejection', () => {
    const first = { ...anLac.items[0], required: true };
    const album = { ...anLac, items: [first, { ...first, assetId: 'next', position: 1, description: 'Ghi chú' }] };
    const turn = replyTurnData([line('a', 'Xin lịch HSK3 An Lạc kỳ 2')], ['a'], true);
    const result = selectTurnMedia([album, daNang], turn, [], ['a']);
    expect(prepareMediaAnswer({ media: [{ id: 'al:next' }, { id: 'dn:image' }, { id: 'al:image' }, { id: 'fake' }] }, result))
      .toEqual({ raw: { media: [{ id: 'al:image' }, { id: 'al:next' }, { id: 'fake' }] }, dropped: ['scope_mismatch'] });
  });
});
