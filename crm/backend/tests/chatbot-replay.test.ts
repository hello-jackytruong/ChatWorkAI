import { expect, it } from 'vitest';
it('replays only pinned messages and leaves deleted or changed slots unavailable', async () => {
  const fixtures = [
    { id: 'a', content: '100 đ', isDeleted: false },
    { id: 'b', content: 'private', isDeleted: true },
    { id: 'late', content: 'late history', isDeleted: false },
  ];
  const mod = await import('../src/modules/chatbot/engine/inputs.js');
  const pinned = mod.pinMessages([...fixtures.slice(0, 2), { id: 'c', content: 'lost', isDeleted: false }]);
  expect(
    mod.resolvePinned(pinned, fixtures).map((x: { id: string; content: string | null }) => [x.id, x.content]),
  ).toEqual([
    ['a', '100 đ'],
    ['b', null],
    ['c', null],
  ]);
});
