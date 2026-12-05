export const CARD_STATUSES = ['ISSUED', 'SPENT', 'CANCELLED'] as const;
export const CARD_DATE_FIELDS = ['createdOn', 'issuedOn', 'spendDueOn', 'cancelDueOn'] as const;
export class CustomerProfileError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
  }
}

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

export function validateIssueDate(issuedOn: Date | null | undefined) {
  if (issuedOn && issuedOn.getUTCFullYear() === 9999 && issuedOn.getUTCMonth() >= 6) {
    throw new CustomerProfileError(400, 'INVALID_CARD_PROFILE_DATE', 'Hạn hủy thẻ phải nằm trong khoảng ngày có thể lưu');
  }
}
