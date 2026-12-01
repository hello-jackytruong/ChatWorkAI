export function judgeThreshold(base: number, cases: ReadonlyArray<{ verdict: string }>) {
  const delta =
    cases.reduce((score, c) => score + (c.verdict === 'intruded' ? 1 : c.verdict === 'missed' ? -1 : 0), 0) *
    0.05;
  return Math.min(1, Math.max(0, base + Math.max(-0.2, Math.min(0.2, delta))));
}
