import { expect, it } from 'vitest';
it('defaults to 0.60 and caps reversible, opposing feedback per scoped sample', async () => {
  const { judgeThreshold } = await import('../src/modules/chatbot/engine/judge.js');
  expect(judgeThreshold(0.6, [])).toBe(0.6);
  expect(judgeThreshold(0.6, [{ verdict: 'missed' }])).toBeCloseTo(0.55);
  expect(judgeThreshold(0.6, [{ verdict: 'intruded' }, { verdict: 'missed' }])).toBe(0.6);
  expect(judgeThreshold(0.6, Array(20).fill({ verdict: 'intruded' }))).toBeCloseTo(0.8);
});
