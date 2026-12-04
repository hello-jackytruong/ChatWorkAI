import { describe, expect, it } from 'vitest';
import { createTurnBudget, readTurnLimit } from '../src/modules/chatbot/engine/turn-budget.js';

describe('assistant turn limits', () => {
  it('keeps legacy limits when the revision omits both options', () => {
    const budget = createTurnBudget({});
    for (let n = 0; n < 6; n++) expect(budget.takeModel()).toBe(true);
    expect(budget.canOfferTools()).toBe(true);
    for (let n = 0; n < 4; n++) expect(budget.takeLegacyMcp()).toBe(true);
    expect(budget.takeLegacyMcp()).toBe(false);
  });

  it('counts judge, answer and repair against the same model limit', () => {
    const budget = createTurnBudget({ maxModelCalls: 2 });
    expect(budget.takeModel()).toBe(true);
    expect(budget.canOfferTools()).toBe(false);
    expect(budget.takeModel()).toBe(true);
    expect(budget.takeModel()).toBe(false);
  });

  it('counts all accepted tools and rejects over-budget batches without consuming them', () => {
    const budget = createTurnBudget({ maxToolCalls: 6 });
    expect(budget.takeToolBatch(5, 5)).toBe(false);
    expect(budget.takeToolBatch(4, 4)).toBe(true);
    expect(budget.takeToolBatch(2, 1)).toBe(false);
    expect(budget.takeToolBatch(2, 0)).toBe(true);
    expect(budget.canOfferTools()).toBe(false);
  });

  it('validates nullable integer limits and preserves zero tools', () => {
    expect(readTurnLimit(null, 0, 20)).toBeNull();
    expect(readTurnLimit(undefined, 1, 6)).toBeNull();
    expect(readTurnLimit(0, 0, 20)).toBe(0);
    for (const input of [-1, 0, 1.5, '2', 7]) expect(() => readTurnLimit(input, 1, 6)).toThrow();
  });
});
