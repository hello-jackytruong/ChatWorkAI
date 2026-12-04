export const ANSWER_ROUNDS = 4;

export function readTurnLimit(value: unknown, min: number, max: number): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Giới hạn phải là số nguyên từ ${min} đến ${max}.`);
  }
  return value;
}

export function createTurnBudget(limits: { maxModelCalls?: number | null; maxToolCalls?: number | null }) {
  const { maxModelCalls, maxToolCalls } = limits;
  let models = 0;
  let tools = 0;
  let mcp = 0;
  return {
    canCallModel: () => maxModelCalls == null || models < maxModelCalls,
    takeModel() {
      if (maxModelCalls != null && models >= maxModelCalls) return false;
      models++;
      return true;
    },
    hasToolCapacity: () => maxToolCalls == null || tools < maxToolCalls,
    canOfferTools: () => (maxModelCalls == null || models + 1 < maxModelCalls) &&
      (maxToolCalls == null || tools < maxToolCalls),
    takeToolBatch(count: number, mcpCount: number) {
      if (maxToolCalls == null) return true;
      if (tools + count > maxToolCalls || mcp + mcpCount > 4) return false;
      tools += count;
      mcp += mcpCount;
      return true;
    },
    takeLegacyMcp: () => maxToolCalls != null || ++mcp <= 4,
  };
}
