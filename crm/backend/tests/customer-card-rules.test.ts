import { describe, expect, it } from 'vitest';
import { activationSummary, addCalendarMonths, businessDate, validateProfileDates, vietnamToday } from '../src/modules/customer-profiles/customer-card-rules.js';

const day = (value: string) => new Date(value + 'T00:00:00.000Z');

describe('customer card calendar rules', () => {
  it('uses Vietnam midnight and validates real date-only inputs', () => {
    expect(vietnamToday(new Date('2026-12-02T16:59:59.999Z'))).toEqual(day('2026-12-02'));
    expect(vietnamToday(new Date('2026-12-02T17:00:00.000Z'))).toEqual(day('2026-12-03'));
    expect(businessDate('2024-02-29')).toEqual(day('2024-02-29'));
    expect(() => businessDate('2026-02-29')).toThrow();
    expect(() => businessDate('2026-02-01T00:00:00Z')).toThrow();
  });

  it('includes the deadline day and retains actual late activation', () => {
    const due = day('2027-01-02');
    expect(activationSummary(null, null, day('2026-12-03'))).toEqual({ activationStatus: 'NO_DEADLINE', daysUntilActivationDue: null });
    expect(activationSummary(due, null, due)).toEqual({ activationStatus: 'PENDING', daysUntilActivationDue: 0 });
    expect(activationSummary(due, null, day('2027-01-03'))).toEqual({ activationStatus: 'OVERDUE', daysUntilActivationDue: -1 });
    expect(activationSummary(due, day('2027-01-04'), day('2027-01-04'))).toEqual({ activationStatus: 'ACTIVATED', daysUntilActivationDue: -2 });
  });

  it('clamps annual waiver deadlines and treats zero months as no waiver', () => {
    expect(addCalendarMonths(day('2026-01-31'), 1)).toEqual(day('2026-02-28'));
    expect(addCalendarMonths(day('2024-01-31'), 1)).toEqual(day('2024-02-29'));
    expect(addCalendarMonths(day('2026-12-31'), 2)).toEqual(day('2027-02-28'));
    expect(addCalendarMonths(day('2026-01-31'), 0)).toBeNull();
    expect(addCalendarMonths(day('2026-01-31'), null)).toBeNull();
    expect(addCalendarMonths(null, 12)).toBeNull();
  });

  it('requires approval before issuance or activation and checks ordering of known dates', () => {
    const blank = { submittedOn: null, approvedOn: null, issuedOn: null, activatedOn: null, status: 'SUBMITTED' } as const;
    expect(() => validateProfileDates(blank)).not.toThrow();
    expect(() => validateProfileDates({ ...blank, status: 'APPROVED' })).toThrow();
    expect(() => validateProfileDates({ ...blank, issuedOn: day('2026-01-30') })).toThrow();
    expect(() => validateProfileDates({ ...blank, activatedOn: day('2026-01-30') })).toThrow();
    expect(() => validateProfileDates({ ...blank, approvedOn: day('2026-01-30'), activatedOn: day('2026-01-29') })).toThrow();
    expect(() => validateProfileDates({ ...blank, approvedOn: day('2026-01-30'), issuedOn: day('2026-02-01'), activatedOn: day('2026-01-31') })).toThrow();
    expect(() => validateProfileDates({ ...blank, submittedOn: day('2026-02-01'), approvedOn: day('2026-01-31') })).toThrow();
    expect(() => validateProfileDates({ ...blank, approvedOn: day('2026-01-30'), activatedOn: day('2026-05-01') })).not.toThrow();
  });
});
