import { normalizePhone } from '../../shared/utils/phone.js';
import { isBlurContaminated } from '../privacy/redact.js';
import {
  CARD_DATE_FIELDS, CARD_STATUSES, businessDate, CustomerProfileError,
} from './customer-card-rules.js';

function invalid(field: string): never {
  throw new CustomerProfileError(400, 'INVALID_CARD_PROFILE_INPUT', 'Trường không hợp lệ hoặc bắt buộc: ' + field);
}

type Rule<T> = (value: unknown, field: string) => T;

function fields<const T extends Record<string, Rule<unknown>>>(input: unknown, rules: T) {
  const source = input ?? {};
  if (typeof source !== 'object' || Array.isArray(source)) invalid('object');
  // Never reflect unknown property names or supplied field values in the error.
  const result: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(source)) {
    if (!Object.hasOwn(rules, field)) invalid('object');
    result[field] = rules[field](value, field);
  }
  return result as { [Key in keyof T]?: ReturnType<T[Key]> };
}

const text = (max: number): Rule<string> => (input, field) => {
  if (typeof input !== 'string' || input.includes('\u0000')) invalid(field);
  const value = input.trim();
  if (!value || value.length > max) invalid(field);
  return value;
};

const nullable = <T>(rule: Rule<T>): Rule<T | null> => (input, field) => input === null ? null : rule(input, field);

const integer = (min: number, max: number): Rule<number> => (input, field) => {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) invalid(field);
  return input;
};

const queryInteger = (min: number, max: number): Rule<number> => (input, field) => {
  if (typeof input !== 'string' || !/^\d+$/.test(input)) invalid(field);
  return integer(min, max)(Number(input), field);
};

const boolean: Rule<boolean> = (value, field) => {
  if (typeof value !== 'boolean') invalid(field);
  return value;
};

const queryBoolean: Rule<boolean> = (value, field) => {
  if (value !== 'true' && value !== 'false') invalid(field);
  return value === 'true';
};

const oneOf = <T extends string>(values: readonly T[]): Rule<T> => (value, field) => {
  const match = values.find(entry => entry === value);
  if (!match) invalid(field);
  return match;
};

const date: Rule<Date> = (value, field) => {
  if (typeof value !== 'string') invalid(field);
  return businessDate(value);
};

export const PHONE_CHARACTERS = /^\+?[0-9().\s-]+$/;

const phone: Rule<string> = (value, field) => {
  const valueText = text(40)(value, field);
  if (!PHONE_CHARACTERS.test(valueText) || !normalizePhone(valueText)) invalid(field);
  return valueText;
};

const name: Rule<string> = (value, field) => {
  const valueText = text(240)(value, field);
  if (isBlurContaminated(valueText)) invalid(field);
  return valueText;
};

const id = text(128);
const dossier = {
  cardProductId: nullable(id),
  issuedOn: nullable(date),
  cardStatus: nullable(oneOf(CARD_STATUSES)),
  note: nullable(text(4000)),
};

export function createProfileInput(input: unknown) {
  const { fullName, phone: primaryPhone, contactId, ...data } = fields(input, {
    ...dossier, fullName: name, phone, contactId: id,
  });
  if (!fullName) invalid('fullName');
  if (!primaryPhone) invalid('phone');
  return { fullName, phone: primaryPhone, contactId, data };
}

export function updateProfileInput(input: unknown) {
  const { contact, ...data } = fields(input, { ...dossier, contact: contactInfoInput });
  if (!contact && Object.keys(data).length === 0) invalid('object');
  return { contact, data };
}

export function contactInfoInput(input: unknown) {
  const data = fields(input, { fullName: name, phone });
  if (Object.keys(data).length === 0) invalid('object');
  return data;
}

export type ProfileData = ReturnType<typeof createProfileInput>['data'];

export function profileListInput(input: unknown, search: boolean) {
  const { page = 1, limit = 50, ...filters } = fields(input, {
    ...(search ? { q: text(240) } : {}), contactId: id,
    cardProductId: id,
    cardStatus: oneOf([...CARD_STATUSES, 'UNISSUED'] as const),
    dateField: oneOf(CARD_DATE_FIELDS), from: date, to: date,
    outstanding: oneOf(['SPEND', 'CANCEL'] as const),
    page: (search ? integer : queryInteger)(1, 1000), limit: (search ? integer : queryInteger)(1, 100),
  });
  if ((filters.from || filters.to) && !filters.dateField) invalid('dateField');
  if (filters.from && filters.to && filters.from > filters.to) invalid('to');
  return { ...filters, page, limit };
}

export function cardProductListInput(input: unknown) {
  return fields(input, { includeInactive: queryBoolean, includeUsedInactive: queryBoolean });
}

export function cardProductInput(input: unknown) {
  const data = fields(input, {
    name: text(160), active: boolean,
  });
  if (Object.keys(data).length === 0) invalid('object');
  return data;
}
