const identifiers = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|\b\d{4}-\d{2}-\d{2}\b|((?<![\d+])\+?\d(?:[\p{Zs}.-]*\d){11}(?!\d))/giu;
const textKeys = new Set(['content', 'text', 'title', 'description', 'caption', 'message', 'msg', 'quote', 'attachments', 'senderName', 'recipientName']);

function maskText(value: string) {
  return value.replace(/[０-９]/gu, digit => String(digit.charCodeAt(0) - 0xff10)).replace(identifiers, (match, cardId: string | undefined, offset: number) => {
    if (!cardId) return match;
    const prefix = value.slice(Math.max(0, offset - 48), offset);
    const markedCccd = /(?:CCCD|căn cước)\s*[:#]?\s*$/iu.test(prefix);
    const markedPhone = /(?:sđt|số điện thoại|điện thoại|phone)\s*["']?\s*[:=]?\s*["']?\s*$/iu.test(prefix);
    if (!markedCccd && (markedPhone || match.startsWith('+84'))) return match;
    const mask = !markedCccd && match.startsWith('84') ? '?' : '•';
    let digits = 0;
    return match.replace(/\d/g, (digit) => ++digits <= 6 ? mask : digit);
  });
}

export function redactCardIdentifiers<T>(value: T): T {
  if (typeof value === 'string') return maskText(value) as T;
  if (Array.isArray(value)) return value.map(redactCardIdentifiers) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, field]) =>
      [key, textKeys.has(key) ? redactCardIdentifiers(field) : field])) as T;
  }
  return value;
}

export type ProfileConfirmation = { approve: boolean; code: string } | { approve: true; quoteRemoteId: string };

export function parseProfileConfirmation(text: string, quoteRemoteId?: string): ProfileConfirmation | null {
  if (quoteRemoteId && /^ok$/iu.test(text.trim())) return { approve: true, quoteRemoteId };
  const match = /^(xác nhận|xac nhan|hủy|huy)\s+([a-f\d]{8})$/iu.exec(text.trim());
  return match ? { approve: !/^h/iu.test(match[1]), code: match[2].toLowerCase() } : null;
}

export function normalizeProfileSuffix(value: unknown) {
  if (typeof value !== 'string') return value;
  const digits = value.replace(/[•\p{Zs}.-]/gu, '');
  if (/^\d{12}$/.test(digits)) return digits.slice(-6);
  return /^\d{6}$/.test(digits) ? digits : value;
}

export function redactProfileToolArguments(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, redactToolValue(key, value)]));
}

function redactToolValue(key: string, value: unknown): unknown {
  if (key === 'cccdLast6') return redactCardIdentifiers(normalizeProfileSuffix(value));
  if (key === 'phone' || key === 'profileId' || key === 'cardProductId') return value;
  if (Array.isArray(value)) return value.map(item => redactToolValue('', item));
  if (value && typeof value === 'object') return redactProfileToolArguments(value as Record<string, unknown>);
  return redactCardIdentifiers(value);
}
