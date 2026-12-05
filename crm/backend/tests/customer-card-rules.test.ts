import { describe, expect, it } from 'vitest';
import { businessDate, validateIssueDate, vietnamToday } from '../src/modules/customer-profiles/customer-card-rules.js';

const day = (value: string) => new Date(value + 'T00:00:00.000Z');

describe('customer card calendar rules', () => {
  it('uses Vietnam midnight and validates real date-only inputs', () => {
    expect(vietnamToday(new Date('2026-12-02T16:59:59.999Z'))).toEqual(day('2026-12-02'));
    expect(vietnamToday(new Date('2026-12-02T17:00:00.000Z'))).toEqual(day('2026-12-03'));
    expect(businessDate('2024-02-29')).toEqual(day('2024-02-29'));
    expect(() => businessDate('2026-02-29')).toThrow();
    expect(() => businessDate('2026-02-01T00:00:00Z')).toThrow();
  });

  it('allows an absent issuance date and prevents derived deadlines past year 9999', () => {
    expect(() => validateIssueDate(null)).not.toThrow();
    expect(() => validateIssueDate(day('9999-06-30'))).not.toThrow();
    expect(() => validateIssueDate(day('9999-07-01'))).toThrow();
  });
});
