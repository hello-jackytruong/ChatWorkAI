import { onScopeDispose, ref } from 'vue';
import { api } from '@/api/index';

export type HistoryOperation = {
  accountId: string;
  operationId: string;
  target: 'contacts' | 'history';
  status: 'pending' | 'interrupted' | 'completed' | 'partial' | 'failed';
  code?: string;
  phase?: string;
  result?: Record<string, number>;
};
type Admission = { requestStatus: string; operation: HistoryOperation };
const route = (accountId: string) => `/zalo-accounts/${encodeURIComponent(accountId)}/sync-operations`;

export function describeHistoryOperation(operation: HistoryOperation) {
  const count = operation.result?.messagesBackfilled;
  const messages = count === undefined ? '' : ` Đã nhập ${count.toLocaleString('vi-VN')} tin nhắn.`;
  if (operation.code === 'ZALO_SYNC_CANCELLED') return 'Đã dừng đồng bộ.' + messages;
  const heldFiles = (operation.result?.media_retryable ?? 0) + (operation.result?.media_pending ?? 0) +
    (operation.result?.media_unavailable ?? 0);
  const media = heldFiles ? ` Còn ${heldFiles.toLocaleString('vi-VN')} tệp chưa lưu được.` : '';
  switch (operation.status) {
    case 'pending':
      if (operation.phase === 'media') return 'Đang lưu tệp lịch sử.' + messages + media;
      return 'Đang đồng bộ lịch sử chat…' + messages;
    case 'completed':
      return 'Đã đồng bộ lịch sử chat.' + messages;
    case 'partial':
      return 'Đồng bộ một phần.' + messages + ' Có dữ liệu chưa lấy được từ Zalo.' + media;
    case 'interrupted':
      return 'Đồng bộ bị gián đoạn.' + messages + ' Bạn có thể thử lại.';
    case 'failed':
      return operation.code === 'ZALO_SYNC_RATE_LIMITED'
        ? 'Zalo đang giới hạn tần suất. Vui lòng thử lại sau.'
        : 'Đồng bộ lịch sử thất bại.' + messages;
  }
}

export function useZaloHistorySync(onUpdate?: (operation: HistoryOperation) => void) {
  const operation = ref<HistoryOperation | null>(null);
  const error = ref('');
  const submitting = ref(false);
  const keys = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let account = '';

  function reset(id = '') {
    clearTimeout(timer);
    controller?.abort();
    account = id;
    operation.value = null;
    error.value = '';
    submitting.value = false;
    controller = new AbortController();
    return controller;
  }

  function update(id: string, request: AbortController, item: HistoryOperation | null) {
    if (request.signal.aborted || account !== id) return;
    if (item && (item.accountId !== id || item.target !== 'history')) return;
    error.value = '';
    operation.value = item;
    if (!item) return;
    onUpdate?.(item);
    if (!request.signal.aborted && item.status === 'pending') schedule(id, request, item.operationId, 1500);
  }

  function schedule(id: string, request: AbortController, operationId: string | undefined, delay: number) {
    timer = setTimeout(() => void fetchStatus(id, request, operationId, delay), delay);
  }

  async function fetchStatus(id: string, request: AbortController, operationId?: string, delay = 1500) {
    try {
      const { data } = await api.get<{ operation: HistoryOperation | null }>(
        route(id) + (operationId ? '/' + encodeURIComponent(operationId) : ''),
        { params: { target: 'history' }, signal: request.signal },
      );
      update(id, request, data.operation);
    } catch (cause) {
      if (request.signal.aborted) return;
      const status = (cause as { response?: { status?: number } }).response?.status;
      error.value = status === 403 ? 'Bạn không có quyền xem đồng bộ.' : 'Chưa đọc được tiến độ đồng bộ.';
      if (!status || status === 429 || status >= 500) {
        schedule(id, request, operationId, Math.min(delay * 2, 15000));
      } else if (operationId) {
        operation.value = null;
      }
    }
  }

  async function track(id?: string) {
    if (id && account === id && (submitting.value || operation.value?.status === 'pending')) return;
    const request = reset(id);
    if (id) await fetchStatus(id, request);
  }

  async function start(id: string, resumeOperationId?: string) {
    if (account === id && (submitting.value || operation.value?.status === 'pending')) return operation.value;
    const request = reset(id);
    submitting.value = true;
    const idempotencyKey = keys.get(id) ?? crypto.randomUUID();
    keys.set(id, idempotencyKey);
    try {
      const { data } = await api.post<Admission>(route(id), { target: 'history', confirm: true, idempotencyKey, ...(resumeOperationId && { resumeOperationId }) },
        { signal: request.signal });
      if (request.signal.aborted) return null;
      keys.delete(id);
      if (data.requestStatus === 'busy' && data.operation.target !== 'history') {
        throw new Error('Tài khoản đang có tác vụ đồng bộ khác.');
      }
      update(id, request, data.operation);
      return data.operation;
    } catch (cause) {
      if (request.signal.aborted) return null;
      const response = (cause as { response?: { data?: { error?: string }; status?: number } }).response;
      if (response?.status && response.status < 500) keys.delete(id);
      error.value = response?.data?.error || (cause instanceof Error ? cause.message : 'Không thể bắt đầu đồng bộ.');
      throw new Error(error.value);
    } finally {
      if (!request.signal.aborted) submitting.value = false;
    }
  }

  async function cancel(id: string) {
    const current = operation.value;
    if (account !== id || current?.status !== 'pending') return;
    const request = controller;
    if (!request) return;
    const { data } = await api.post<{ operation: HistoryOperation | null }>(
      route(id) + '/' + encodeURIComponent(current.operationId) + '/cancel', {}, { signal: request.signal },
    );
    if (request.signal.aborted) return;
    // Discard any GET started before the cancellation response.
    const next = reset(id);
    update(id, next, data.operation);
  }

  onScopeDispose(() => reset());
  return { operation, error, submitting, start, track, cancel };
}
