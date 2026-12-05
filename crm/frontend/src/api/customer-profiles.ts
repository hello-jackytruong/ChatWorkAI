import { api } from '@/api/index';
import { formatInOrgTz } from '@/composables/use-org-timezone';

export const customerProfilesPath = '/contacts/customer-profiles';

export const cardStatusLabels = {
  UNISSUED: 'Chưa phát hành',
  ISSUED: 'Đã phát hành',
  SPENT: 'Đã chi tiêu',
  CANCELLED: 'Đã hủy',
} as const;
export type CardStatusFilter = keyof typeof cardStatusLabels;
export type CardStatus = Exclude<CardStatusFilter, 'UNISSUED'>;
export type CardDateField = 'issuedOn' | 'spendDueOn' | 'cancelDueOn';

export interface CardProduct {
  id: string;
  name: string;
  active: boolean;
}

export interface ProfileContact {
  id: string;
  fullName: string | null;
  phone: string | null;
}

export interface CustomerProfile extends CardFields {
  id: string;
  canEdit?: boolean;
  contact: ProfileContact;
  cardProductName: string | null;
  spendDueOn: string | null;
  cancelDueOn: string | null;
}

interface ProfileQuery {
  q?: string;
  contactId?: string;
  cardProductId?: string;
  cardStatus?: CardStatusFilter;
  dateField?: CardDateField;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

export interface ProfileList {
  items: CustomerProfile[];
  total: number;
  cardCounts: Record<CardStatusFilter, number>;
  canEditContact?: boolean;
}

export type CardFields = {
  cardProductId: string | null;
  issuedOn: string | null;
  cardStatus: CardStatus | null;
  note: string | null;
};

type CreateProfile = Partial<CardFields> & {
  fullName: string;
  phone: string;
  contactId?: string;
};

export async function listCustomerProfiles(params: Omit<ProfileQuery, 'q'>, signal?: AbortSignal) {
  const { data } = await api.get<ProfileList>('/customer-profiles', { params, signal });
  return data;
}

export async function searchCustomerProfiles(filters: ProfileQuery, signal?: AbortSignal) {
  const { data } = await api.post<ProfileList>('/customer-profiles/search', filters, { signal });
  return data;
}

export async function getCustomerProfile(id: string, signal?: AbortSignal) {
  const { data } = await api.get<CustomerProfile>('/customer-profiles/' + encodeURIComponent(id), { signal });
  return data;
}

export async function createCustomerProfile(payload: CreateProfile) {
  const { data } = await api.post<CustomerProfile>('/customer-profiles', payload);
  return data;
}

export async function updateCustomerProfile(id: string, payload: Partial<CardFields> & { contact?: { fullName?: string; phone?: string } }) {
  const { data } = await api.patch<CustomerProfile>('/customer-profiles/' + encodeURIComponent(id), payload);
  return data;
}

export async function listCardProducts(inactive?: 'includeInactive' | 'includeUsedInactive', signal?: AbortSignal) {
  const params = inactive ? { [inactive]: true } : {};
  const { data } = await api.get<{ items: CardProduct[] }>('/card-products', { params, signal });
  return data.items;
}

export async function saveCardProduct(payload: Pick<CardProduct, 'name' | 'active'>, id?: string) {
  const { data } = id
    ? await api.patch<CardProduct>('/card-products/' + encodeURIComponent(id), payload)
    : await api.post<CardProduct>('/card-products', payload);
  return data;
}

export function formatProfileDate(date: string | null) {
  // The API returns a calendar date, so formatting must preserve its day.
  return formatInOrgTz(date, '+00:00', { dateOnly: true });
}

export function profileApiError(error: unknown, fallback: string) {
  const response = (error as { response?: { data?: { error?: string } } })?.response;
  return {
    message: response?.data?.error || fallback,
  };
}
