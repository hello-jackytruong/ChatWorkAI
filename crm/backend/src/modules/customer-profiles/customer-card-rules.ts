import type { CustomerCardStatus } from '@prisma/client';

export const DEFAULT_ACTIVATION_DAYS = 30;
export const MAX_ACTIVATION_DAYS = 3650;
export const MAX_WAIVER_MONTHS = 1200;

export const SPENDING_STATUSES = ['UNKNOWN', 'NOT_SPENT', 'SPENT'] as const;
export const PROFILE_STATUSES = ['SUBMITTED', 'NEEDS_INFO', 'APPROVED', 'REJECTED'] as const;
export const ACTIVATION_STATUSES = ['NO_DEADLINE', 'PENDING', 'OVERDUE', 'ACTIVATED'] as const;
export type ActivationStatus = typeof ACTIVATION_STATUSES[number];

export class CustomerProfileError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string, readonly existingProfileId?: string) {
    super(message);
  }
}

const DAY_MS = 86_400_000;
const VIETNAM_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function formatBusinessDate(value: Date | null): string | null {
  return value?.toISOString().split('T', 1)[0] ?? null;
}

export function businessDate(value: string): Date {
  const date = new Date(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000') ||
      !Number.isFinite(date.getTime()) || formatBusinessDate(date) !== value) {
    throw new CustomerProfileError(400, 'INVALID_CARD_PROFILE_DATE', 'Ngày phải hợp lệ và có định dạng YYYY-MM-DD');
  }
  return date;
}

export function vietnamToday(now = new Date()): Date {
  const parts = VIETNAM_DATE.formatToParts(now);
  const date = (part: 'year' | 'month' | 'day') => parts.find(({ type }) => type === part)!.value.padStart(part === 'year' ? 4 : 2, '0');
  return businessDate(date('year') + '-' + date('month') + '-' + date('day'));
}

export function activationSummary(due: Date | null, activated: Date | null, today: Date): {
  activationStatus: ActivationStatus; daysUntilActivationDue: number | null;
} {
  const daysUntilActivationDue = due === null ? null : (due.getTime() - today.getTime()) / DAY_MS;
  let activationStatus: ActivationStatus = 'NO_DEADLINE';
  if (activated) activationStatus = 'ACTIVATED';
  else if (daysUntilActivationDue !== null) activationStatus = daysUntilActivationDue < 0 ? 'OVERDUE' : 'PENDING';
  return { activationStatus, daysUntilActivationDue };
}

export function addCalendarMonths(date: Date | null, months: number | null): Date | null {
  if (date === null || !months) return null;
  const result = new Date(date);
  const originalDay = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months + 1, 0);
  result.setUTCDate(Math.min(originalDay, result.getUTCDate()));
  return result;
}

export function validateProfileDates(profile: {
  status: CustomerCardStatus;
  submittedOn: Date | null;
  approvedOn: Date | null;
  issuedOn: Date | null;
  activatedOn: Date | null;
  activationDays?: number;
  annualFeeWaiverMonths?: number | null;
}): void {
  const { status, submittedOn, approvedOn, issuedOn, activatedOn } = profile;
  if (!approvedOn && (status === 'APPROVED' || issuedOn || activatedOn)) {
    throw new CustomerProfileError(400, 'CARD_PROFILE_APPROVAL_DATE_REQUIRED', 'Cần nhập ngày duyệt cho hồ sơ đã duyệt, đã ra thẻ hoặc đã kích hoạt');
  }
  const knownDates = [submittedOn, approvedOn, issuedOn, activatedOn].filter((date): date is Date => date !== null);
  if (knownDates.some((date, index) => index > 0 && date < knownDates[index - 1])) {
    throw new CustomerProfileError(400, 'INVALID_CARD_PROFILE_DATE_ORDER', 'Ngày lên hồ sơ, duyệt, ra thẻ và kích hoạt phải theo thứ tự');
  }
  if (approvedOn && (new Date(approvedOn.getTime() + (profile.activationDays ?? 0) * DAY_MS).getUTCFullYear() > 9999 ||
      (addCalendarMonths(approvedOn, profile.annualFeeWaiverMonths ?? null)?.getUTCFullYear() ?? 0) > 9999)) {
    throw new CustomerProfileError(400, 'INVALID_CARD_PROFILE_DATE', 'Hạn theo dõi phải nằm trong khoảng ngày có thể lưu');
  }
}
