import { api } from '@/api/index';
import { formatInOrgTz } from '@/composables/use-org-timezone';

export const customerProfilesPath = '/contacts/customer-profiles';

export const profileStatusLabels = {
  SUBMITTED: 'Đã lên hồ sơ',
  NEEDS_INFO: 'Cần bổ sung',
  APPROVED: 'Đã duyệt',
  REJECTED: 'Từ chối',
} as const;

export const activationStatusLabels = {
  NO_DEADLINE: 'Chưa có hạn',
  PENDING: 'Chờ kích hoạt',
  OVERDUE: 'Quá hạn',
  ACTIVATED: 'Đã kích hoạt',
} as const;

export const spendingStatusLabels = {
  UNKNOWN: 'Chưa có dữ liệu',
  NOT_SPENT: 'Chưa chi tiêu',
  SPENT: 'Đã chi tiêu',
} as const;

export type ProfileStatus = keyof typeof profileStatusLabels;
export type ActivationStatus = keyof typeof activationStatusLabels;
export type SpendingStatus = keyof typeof spendingStatusLabels;

export interface CardProduct {
  id: string;
  name: string;
  activationDays: number;
  annualFeeWaiverMonths: number;
  active: boolean;
}

export interface ProfileContact {
  id: string;
  fullName: string | null;
  phone: string | null;
  email?: string | null;
}

export interface ProfileFields {
  company: string | null;
  cccdLast6: string | null;
  cardProductId: string | null;
  creditLimit: number | null;
  submittedOn: string | null;
  approvedOn: string | null;
  issuedOn: string | null;
  activatedOn: string | null;
  status: ProfileStatus;
  spendingStatus?: SpendingStatus;
}

export interface CustomerProfile extends ProfileFields {
  id: string;
  canEdit?: boolean;
  spendingConfirmedAt?: string | null;
  contact: ProfileContact;
  cardProductName: string | null;
  activationDays: number;
  annualFeeWaiverMonths: number | null;
  activationDueOn: string | null;
  activationStatus: ActivationStatus;
  daysUntilActivationDue: number | null;
  annualFeeWaiverEndsOn: string | null;
}

interface ProfileQuery {
  q?: string;
  cccdLast6?: string;
  contactId?: string;
  status?: ProfileStatus;
  cardProductId?: string;
  activationStatus?: ActivationStatus;
  spendingStatus?: SpendingStatus;
  page?: number;
  limit?: number;
}

export interface ProfileList {
  items: CustomerProfile[];
  total: number;
  counts: Record<ProfileStatus, number>;
  spendingCounts?: Record<SpendingStatus, number>;
  canEditContact?: boolean;
}

type CreateProfile = Partial<ProfileFields> & {
  fullName: string;
  phone: string;
  email?: string;
  contactId?: string;
};

export async function listCustomerProfiles(params: Omit<ProfileQuery, 'q' | 'cccdLast6'>, signal?: AbortSignal) {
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

export async function updateCustomerProfile(id: string, payload: Partial<ProfileFields>) {
  const { data } = await api.patch<CustomerProfile>('/customer-profiles/' + encodeURIComponent(id), payload);
  return data;
}

export async function listCardProducts(inactive?: 'includeInactive' | 'includeUsedInactive', signal?: AbortSignal) {
  const params = inactive ? { [inactive]: true } : {};
  const { data } = await api.get<{ items: CardProduct[] }>('/card-products', { params, signal });
  return data.items;
}

export async function saveCardProduct(payload: Omit<CardProduct, 'id'>, id?: string) {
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
  const response = (error as { response?: { status?: number; data?: { error?: string; existingProfileId?: string } } })?.response;
  return {
    message: response?.data?.error || fallback,
    existingProfileId: response?.status === 409 ? response.data?.existingProfileId : undefined,
  };
}
