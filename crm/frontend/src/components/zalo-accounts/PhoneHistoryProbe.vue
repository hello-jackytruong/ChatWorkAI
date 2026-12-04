<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import { api } from '@/api/index';

import type { HistoryOperation } from '@/composables/use-zalo-history-sync';

type Source = Pick<HistoryOperation, 'status' | 'code' | 'result'>;
type Probe = Source & {
  operationId: string;
  phase?: string;
  sources?: { phone: Source; history: Source };
};
const props = defineProps<{
  accountId: string;
  connected: boolean;
  history?: HistoryOperation | null;
  historyError?: string;
  historyBusy?: boolean;
}>();
const emit = defineEmits<{
  'start-history': [];
  'resume-history': [];
  'cancel-history': [];
}>();
const enabled = ref(false);
const busy = ref(false);
const operation = ref<Probe | null>(null);
const retained = ref(false);
const error = ref('');
let controller: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let updates = 0;
const checkingAccess = ref(true);

const endpoint = (id: string) => '/zalo-accounts/' + encodeURIComponent(id) + '/phone-history-probe';
const phases: Record<string, string> = {
  awaiting_confirmation: 'Mở Zalo trên điện thoại để xác nhận.',
  awaiting_backup: 'Điện thoại đang chuẩn bị bản sao lưu.',
  downloading: 'Đang nhận gói sao lưu.',
  inspecting: 'Đang giải mã và kiểm tra bản sao lưu.',
  importing_phone: 'Đang nhập hội thoại và tin nhắn từ điện thoại.',
  history: 'Đang lấy lịch sử còn lại từ Zalo.',
  history_media: 'Đang lưu tệp lịch sử.',
};
const errors: Record<string, string> = {
  ZALO_PHONE_DECLINED: 'Yêu cầu đã bị từ chối trên điện thoại.',
  ZALO_PHONE_CONFIRMATION_TIMEOUT: 'Yêu cầu đã hết thời gian xác nhận.',
  ZALO_PHONE_BACKUP_TIMEOUT: 'Điện thoại chưa gửi gói sao lưu trong thời gian chờ.',
  ZALO_PHONE_BACKUP_HOST_OBSERVED: 'Đã nhận thông tin gói từ Zalo. CRM sẽ kiểm tra máy chủ tải trước khi nhận file.',
  ZALO_PHONE_SCHEMA_UNVERIFIED: 'Đã tải và giải mã gói. Chưa nhập tin nhắn hay tệp từ điện thoại.',
  ZALO_PHONE_IMPORT_PARTIAL: 'Một số bản ghi chưa thể nhập hoặc đã hết thời hạn lưu.',
  ZALO_PHONE_STAGING_UNAVAILABLE: 'Kho tạm mã hóa chưa sẵn sàng.',
  ZALO_PHONE_STAGING_CAPACITY: 'Kho tạm đang đầy.',
  ZALO_PHONE_STAGING_INVALID: 'Bản sao lưu tạm không còn đọc được.',
  ZALO_PHONE_STAGING_EXPIRED: 'Bản sao lưu tạm đã hết hạn.',
  ZALO_PHONE_ACCOUNT_UNVERIFIED: 'Chưa xác minh được tài khoản Zalo của bản sao lưu.',
  ZALO_PHONE_DOWNLOAD_NETWORK: 'Kết nối tới máy chủ gói sao lưu bị lỗi.',
  ZALO_PHONE_DOWNLOAD_DENIED: 'Zalo từ chối quyền tải gói sao lưu.',
  ZALO_PHONE_DOWNLOAD_GONE: 'Zalo không còn cung cấp đường dẫn gói sao lưu này.',
  ZALO_PHONE_DOWNLOAD_RATE_LIMITED: 'Zalo đang giới hạn lượt tải. Thử lại sau.',
  ZALO_PHONE_DOWNLOAD_REDIRECT: 'Zalo chuyển sang đường dẫn tải chưa được xác minh.',
  ZALO_PHONE_DOWNLOAD_ENCODING: 'CRM chưa đọc được cách nén phản hồi từ Zalo.',
  ZALO_PHONE_DOWNLOAD_FAILED: 'CRM không tải được gói sao lưu từ Zalo.',
  ZALO_PHONE_ARCHIVE_LIMIT: 'Gói sao lưu vượt giới hạn xử lý của CRM.',
  ZALO_PHONE_ARCHIVE_DECOMPRESSION: 'Đã tải gói sao lưu, nhưng CRM chưa giải nén được dữ liệu bên trong.',
  ZALO_PHONE_BACKUP_SIZE: 'Gói vượt giới hạn kích thước thử nghiệm hoặc tải chưa đủ.',
  ZALO_PHONE_CHECKSUM_UNVERIFIED: 'Chưa nhận diện được mã kiểm tra của gói.',
  ZALO_PHONE_CHECKSUM_MISMATCH: 'Nội dung tải về không khớp mã kiểm tra.',
  ZALO_PHONE_ARCHIVE_INVALID: 'Chưa đọc được định dạng gói sau khi tải.',
  ZALO_PHONE_DOWNLOAD_DESTINATION: 'Máy chủ gửi file chưa được xác minh.',
  ZALO_PHONE_TRANSFER_FORMAT_UNVERIFIED: 'Chưa hỗ trợ định dạng chuyển gói này.',
  ZALO_SYNC_CANCELLED: 'Đã dừng kiểm tra.',
};

function reset() {
  clearTimeout(timer);
  controller?.abort();
  enabled.value = false;
  busy.value = false;
  operation.value = null;
  retained.value = false;
  error.value = '';
  checkingAccess.value = true;
}
function schedule(id: string, request: AbortController, delay: number) {
  clearTimeout(timer);
  timer = setTimeout(() => void load(id, request, delay), delay);
}
async function load(id: string, request: AbortController, delay = 2000) {
  const version = updates;
  try {
    const { data } = await api.get<{ enabled: boolean; retained?: boolean; operation?: Probe | null }>(endpoint(id), { signal: request.signal });
    if (request.signal.aborted || version !== updates) return;
    enabled.value = data.enabled;
    retained.value = data.retained === true;
    operation.value = data.operation ?? null;
    error.value = '';
    if (data.enabled && operation.value?.status === 'pending') schedule(id, request, 2000);
  } catch {
    if (!request.signal.aborted && version === updates) {
      error.value = 'Chưa đọc được trạng thái từ điện thoại.';
      if (enabled.value) schedule(id, request, Math.min(delay * 2, 15000));
    }
  } finally {
    if (!request.signal.aborted) checkingAccess.value = false;
  }
}
watch(() => props.accountId, id => {
  reset();
  controller = new AbortController();
  void load(id, controller);
}, { immediate: true });
onScopeDispose(reset);

async function cancel() {
  if (!operation.value?.operationId || busy.value) return;
  const id = props.accountId;
  const request = controller;
  if (!request) return;
  const job = operation.value.operationId;
  busy.value = true;
  try {
    const { data } = await api.post<{ operation: Probe }>(endpoint(id) + '/' + encodeURIComponent(job) + '/cancel',
      {}, { signal: request.signal });
    if (request.signal.aborted) return;
    updates++;
    clearTimeout(timer);
    operation.value = data.operation;
    retained.value = false;
    error.value = '';
  } catch {
    if (!request.signal.aborted) error.value = 'Chưa dừng được kiểm tra sao lưu.';
  } finally {
    if (!request.signal.aborted) busy.value = false;
  }
}

async function start() {
  if (!enabled.value) {
    emit('start-history');
    return;
  }
  const request = controller;
  if (!request || busy.value || operation.value?.status === 'pending') return;
  const id = props.accountId;
  busy.value = true;
  error.value = '';
  try {
    const { data } = await api.post<{ operation: Probe }>(endpoint(id),
      { confirm: true, idempotencyKey: crypto.randomUUID(), syncAll: true, resume: retained.value }, { signal: request.signal });
    if (request.signal.aborted) return;
    updates++;
    operation.value = data.operation;
    if (operation.value.status === 'pending') schedule(id, request, 1000);
  } catch (cause) {
    const code = (cause as { response?: { data?: { code?: string } } }).response?.data?.code;
    if (code === 'ZALO_PHONE_STAGING_EXPIRED') retained.value = false;
    if (!request.signal.aborted) error.value = code === 'ZALO_SYNC_RUNNING'
      ? 'Nick đang có lượt đồng bộ khác. Đợi lượt đó kết thúc rồi thử lại.'
      : errors[code ?? ''] || 'Chưa thể bắt đầu đồng bộ từ điện thoại.';
  } finally {
    if (!request.signal.aborted) busy.value = false;
  }
}

const combinedPending = computed(() => operation.value?.status === 'pending');
const running = computed(() => combinedPending.value || props.history?.status === 'pending');
const phone = computed(() => operation.value?.sources?.phone ?? operation.value);
const history = computed(() => operation.value?.sources?.history ?? props.history);
const resumable = computed(() => props.history && ['partial', 'failed', 'interrupted'].includes(props.history.status));
const phase = computed(() => operation.value?.phase || '');
const historyRunning = computed(() => props.history?.status === 'pending' ||
  (combinedPending.value && ['history', 'history_media'].includes(phase.value)));

function caption(source?: Source | null, isPhone = false) {
  if (!source) return 'Chưa chạy';
  if (source.code === 'ZALO_SYNC_CANCELLED') return 'Đã dừng';
  if (isPhone && source.code === 'ZALO_PHONE_SCHEMA_UNVERIFIED') return 'Đã giải mã gói';
  if (isPhone && source.code === 'ZALO_PHONE_BACKUP_HOST_OBSERVED') return 'Đã nhận thông tin gói';
  return { pending: 'Đang chạy', completed: 'Hoàn tất', partial: 'Một phần',
    failed: 'Thất bại', interrupted: 'Gián đoạn' }[source.status];
}

function dateRange(result?: Record<string, number>) {
  if (!result?.oldestMessageAt || !result.newestMessageAt) return '';
  const format = (time: number) => new Date(time).toLocaleDateString('vi-VN');
  return format(result.oldestMessageAt) + ' – ' + format(result.newestMessageAt);
}
</script>

<template>
  <section class="history-sync-card" aria-label="Đồng bộ lịch sử">
    <div class="history-sync-heading">
      <h3>Đồng bộ lịch sử</h3>
      <button type="button" class="history-sync-primary"
        :disabled="!connected || busy || checkingAccess || running || historyBusy"
        @click="start">
        {{ enabled ? (retained && !running ? 'Tiếp tục đồng bộ' : 'Đồng bộ tất cả') : 'Đồng bộ lịch sử Zalo' }}
      </button>
    </div>

    <div class="history-sync-rows" aria-live="polite">
      <div class="history-sync-row">
        <div class="history-sync-row-head">
          <strong>Điện thoại</strong>
          <span class="history-sync-badge" :data-state="phone?.status">
            {{ checkingAccess ? 'Đang kiểm tra'
              : !enabled ? (error ? 'Chưa kiểm tra được' : 'Cần quyền chủ nick')
              : combinedPending && historyRunning ? 'Đã xử lý' : caption(phone, true) }}
          </span>
        </div>
        <p v-if="checkingAccess">Đang kiểm tra quyền đồng bộ.</p>
        <p v-else-if="!enabled && !error">Chủ nick có thể xác nhận trên điện thoại. Mở khóa trước nếu nick đang ở chế độ riêng tư.</p>
        <p v-else-if="enabled && !connected">Kết nối nick trước khi đồng bộ.</p>
        <p v-else-if="combinedPending && !historyRunning">{{ phases[phase] || (retained ? 'Đang mở bản sao lưu đã giữ…' : 'Đang gửi yêu cầu tới điện thoại…') }}</p>
        <p v-else-if="phone?.code">{{ errors[phone.code] || 'Không lấy được lịch sử từ điện thoại.' }}</p>
        <p v-else-if="enabled && !phone">Zalo sẽ yêu cầu bạn xác nhận trên điện thoại.</p>
        <p v-if="!combinedPending && phone?.result?.archiveEntries != null">
          {{ phone.result.archiveEntries }} mục trong bản sao lưu.
          <span v-if="phone.result.sqliteFiles">Đã đọc cấu trúc {{ phone.result.sqliteFiles }} cơ sở dữ liệu.</span>
        </p>
        <p v-if="retained && !combinedPending">Bản sao lưu vẫn còn trong kho tạm. Có thể tiếp tục mà không xác nhận lại.</p>
        <div v-if="!combinedPending && phone?.result?.messagesFound != null" class="history-sync-counts">
          <span><b>{{ phone.result.messagesImported ?? 0 }}</b> tin mới</span>
          <span><b>{{ phone.result.messagesDuplicate ?? 0 }}</b> tin đã có</span>
          <span v-if="phone.result.messagesUnmapped">{{ phone.result.messagesUnmapped }} bản ghi chưa ánh xạ</span>
          <span v-if="phone.result.messagesTimed">{{ phone.result.messagesTimed }} tin có hẹn giờ tự xóa</span>
          <span v-if="(phone.result.messagesUnavailable ?? 0) > (phone.result.messagesTimed ?? 0)">
            {{ (phone.result.messagesUnavailable ?? 0) - (phone.result.messagesTimed ?? 0) }} bản ghi không thể khôi phục
          </span>
          <span v-if="phone.result.messagesUnsupported">{{ phone.result.messagesUnsupported }} bản ghi chưa hỗ trợ đầy đủ</span>
          <span v-if="phone.result.writeErrors">{{ phone.result.writeErrors }} lỗi ghi</span>
        </div>
      </div>

      <div class="history-sync-row">
        <div class="history-sync-row-head">
          <strong>Lịch sử từ Zalo</strong>
          <span class="history-sync-badge" :data-state="historyRunning ? 'pending' : history?.status">
            {{ historyRunning ? 'Đang chạy' : combinedPending ? 'Chờ điện thoại' : caption(history) }}
          </span>
        </div>
        <p v-if="historyRunning">{{ phase === 'history_media' ? 'Đang lưu tệp lịch sử.' : 'Đang lấy các trang lịch sử…' }}</p>
        <p v-else-if="history?.status === 'partial' && history.code !== 'ZALO_SYNC_CANCELLED'">
          Zalo chưa xác nhận đã trả hết lịch sử.
        </p>
        <p v-else-if="history?.status === 'failed'">Không hoàn tất lượt đồng bộ lịch sử.</p>
        <div v-if="!combinedPending && history?.result" class="history-sync-counts">
          <span v-if="history.result.messagesBackfilled != null"><b>{{ history.result.messagesBackfilled }}</b> tin mới</span>
          <span v-if="history.result.groupsSynced != null"><b>{{ history.result.groupsSynced }}</b> nhóm đã duyệt</span>
          <span v-if="dateRange(history.result)">{{ dateRange(history.result) }}</span>
          <span v-if="history.result.media_ready"><b>{{ history.result.media_ready }}</b> tệp lịch sử đã lưu</span>
          <span v-if="history.result.media_unavailable">{{ history.result.media_unavailable }} tệp không có nguồn tải</span>
          <span v-if="history.result.media_expired">{{ history.result.media_expired }} tệp đã hết hạn</span>
        </div>
      </div>
    </div>

    <p v-if="error || historyError" class="history-sync-error" role="alert">{{ error || historyError }}</p>
    <div v-if="running || (!operation && resumable)" class="history-sync-controls">
      <button v-if="combinedPending" type="button" :disabled="busy" @click="cancel">Dừng đồng bộ</button>
      <button v-else-if="historyRunning" type="button" @click="emit('cancel-history')">Dừng đồng bộ</button>
      <button v-else type="button" :disabled="!connected" @click="emit('resume-history')">Tiếp tục lịch sử từ Zalo</button>
    </div>
  </section>
</template>

<style scoped>
.history-sync-card { border: 1px solid var(--line, #e2e8f0); border-radius: 12px; padding: 14px; margin-bottom: 16px; }
.history-sync-heading, .history-sync-row-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
.history-sync-heading { flex-wrap: wrap; }
.history-sync-heading h3 { margin: 0; font-size: .95rem; font-weight: 680; }
.history-sync-primary { background: #1674b5; color: white; font-size: .82rem; font-weight: 650; border-radius: 8px; padding: 8px 13px; min-height: 38px; }
.history-sync-primary:disabled { opacity: .52; cursor: default; }
.history-sync-rows { margin-top: 12px; }
.history-sync-row { padding: 11px 0; border-top: 1px solid var(--line, #e2e8f0); font-size: .82rem; }
.history-sync-row p { margin: 5px 0 0; color: var(--ink-2, #475569); line-height: 1.45; }
.history-sync-badge { white-space: nowrap; color: #475569; background: #f1f5f9; border-radius: 6px; padding: 2px 7px; font-size: .72rem; font-weight: 650; }
.history-sync-badge[data-state=pending] { background: #e0f2fe; color: #075985; }
.history-sync-badge[data-state=completed] { background: #dcfce7; color: #166534; }
.history-sync-badge[data-state=partial] { background: #fef3c7; color: #854d0e; }
.history-sync-badge[data-state=failed], .history-sync-error { color: #b42318; }
.history-sync-badge[data-state=failed] { background: #fee4e2; }
.history-sync-counts { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 6px; color: var(--ink-2, #475569); }
.history-sync-controls button { padding: 5px 0; color: #166ca5; font-size: .82rem; font-weight: 600; text-align: left; }
.history-sync-error { font-size: .82rem; margin: 4px 0; }
</style>
