<template>
  <div class="mcp-filter-card">
    <form id="mcp-audit-filters" class="mcp-filters" @submit.prevent="applyFilters">
      <label for="mcp-audit-tool">
        Công cụ
        <input id="mcp-audit-tool" v-model="draft.tool" type="search" maxlength="100" placeholder="VD: search_contacts...">
      </label>
      <label for="mcp-audit-outcome">
        Kết quả
        <select id="mcp-audit-outcome" v-model="draft.outcome">
          <option value="">Tất cả kết quả</option>
          <option v-for="(label, value) in auditOutcomes" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <div class="mcp-filter-actions">
        <button type="submit" class="mcp-primary"><Search :size="14" aria-hidden="true" />Lọc nhật ký</button>
        <button v-if="activeFilterCount" type="button" class="mcp-btn-ghost mcp-btn-sm" @click="resetAuditFilters">
          <X :size="13" aria-hidden="true" />Xóa lọc ({{ activeFilterCount }})
        </button>
      </div>
      <details class="mcp-advanced">
        <summary>
          <SlidersHorizontal :size="13" aria-hidden="true" />
          Bộ lọc nâng cao{{ advancedFilterCount ? ` (${advancedFilterCount})` : '' }}
        </summary>
        <div class="mcp-filters">
          <label for="mcp-audit-from">Từ ngày <input id="mcp-audit-from" v-model="draft.from" type="date" :max="draft.to || '9999-12-31'"></label>
          <label for="mcp-audit-to">Đến ngày <input id="mcp-audit-to" v-model="draft.to" type="date" :min="draft.from || undefined" max="9999-12-31"></label>
          <label v-if="scope === 'workspace'" for="mcp-audit-actor">ID người thực hiện <input id="mcp-audit-actor" v-model="draft.actorId" type="search" maxlength="100" placeholder="ID tài khoản..."></label>
          <label for="mcp-audit-client">ID ứng dụng <input id="mcp-audit-client" v-model="draft.clientId" type="search" maxlength="512" placeholder="VD: codex..."></label>
          <label for="mcp-audit-connection">ID kết nối <input id="mcp-audit-connection" v-model="draft.connectionId" type="search" maxlength="100" placeholder="ID kết nối..."></label>
          <label for="mcp-audit-operation">Thao tác backend <input id="mcp-audit-operation" v-model="draft.operation" type="search" maxlength="200" placeholder="VD: GET /api/v1/contacts"></label>
          <label for="mcp-audit-source">
            Nguồn
            <select id="mcp-audit-source" v-model="draft.source">
              <option value="">Tất cả nguồn</option>
              <option v-for="(label, value) in auditSources" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
        </div>
      </details>
    </form>
    <div class="mcp-pills-bar" role="group" aria-label="Lọc nhanh kết quả nhật ký">
      <button type="button" class="mcp-pill" :class="{ 'is-active': draft.outcome === '' }" @click="quickOutcome('')">Tất cả</button>
      <button
        v-for="(label, value) in auditOutcomes"
        :key="value"
        type="button"
        class="mcp-pill"
        :class="{ 'is-active': draft.outcome === value }"
        @click="quickOutcome(value)"
      >
        {{ label }}
      </button>
    </div>
  </div>

  <form class="mcp-filters mcp-trace-search" @submit.prevent="searchTrace">
    <label for="mcp-trace-id">
      Tra cứu theo mã truy vết
      <input id="mcp-trace-id" v-model="traceQuery" type="search" maxlength="36" required placeholder="Nhập traceId...">
    </label>
    <button type="submit"><Search :size="14" aria-hidden="true" />Tra cứu</button>
  </form>

  <div v-if="traceId" class="mcp-detail">
    <div class="mcp-inline mcp-spread">
      <h3>Truy vết <code>{{ traceId }}</code></h3>
      <div class="mcp-inline">
        <button type="button" @click="copyTrace(traceId)">Sao chép mã</button>
        <button type="button" @click="$emit('select', null)">Đóng truy vết</button>
      </div>
    </div>
    <p v-if="copyMessage" role="status">{{ copyMessage }}</p>
    <p v-if="traceLoading" role="status">Đang tải chi tiết truy vết…</p>
    <div v-else-if="traceError" class="mcp-inline">
      <p role="alert">Không thể tải chi tiết truy vết.</p>
      <button type="button" @click="reloadTrace">Thử lại</button>
    </div>
    <ul v-else-if="trace?.items.length" class="mcp-list" aria-label="Chi tiết truy vết">
      <li v-for="event in trace.items" :key="event.id" class="mcp-row">
        <div class="mcp-inline mcp-spread">
          <h4>{{ event.tool || event.operation || 'Sự kiện MCP' }}</h4>
          <span class="mcp-badge" :data-state="event.outcome">{{ auditOutcomes[event.outcome] || 'Chưa xác định' }}</span>
        </div>
        <dl class="mcp-metadata">
          <div><dt>Thời điểm</dt><dd>{{ formatMcpTime(event.createdAt) }}</dd></div>
          <div><dt>Nguồn</dt><dd>{{ auditSources[event.source] || event.source }}</dd></div>
          <div v-if="event.traceId !== traceId"><dt>Mã bước</dt><dd><code>{{ event.traceId }}</code></dd></div>
          <div v-if="event.actorId"><dt>Người thực hiện</dt><dd><code>{{ event.actorId }}</code></dd></div>
          <div v-if="event.clientId"><dt>Ứng dụng</dt><dd><code>{{ event.clientId }}</code></dd></div>
          <div v-if="event.connectionId"><dt>Kết nối</dt><dd><code>{{ event.connectionId }}</code></dd></div>
          <div v-if="event.tool && event.operation"><dt>Thao tác</dt><dd>{{ event.operation }}</dd></div>
          <div v-if="event.reason"><dt>Lý do</dt><dd><code>{{ event.reason }}</code></dd></div>
          <div v-if="event.durationMs != null"><dt>Thời lượng</dt><dd>{{ event.durationMs }} ms</dd></div>
          <div v-if="event.details?.httpStatus"><dt>Mã HTTP</dt><dd>{{ event.details.httpStatus }}</dd></div>
          <div v-if="event.details?.operationId"><dt>ID thao tác</dt><dd><code>{{ event.details.operationId }}</code></dd></div>
          <div v-if="event.details?.assistantRunId"><dt>ID lượt chạy của Trợ lý</dt><dd><code>{{ event.details.assistantRunId }}</code></dd></div>
          <div v-if="event.details?.toolAttemptId"><dt>ID lần gọi công cụ</dt><dd><code>{{ event.details.toolAttemptId }}</code></dd></div>
          <div v-if="event.details?.resourceType"><dt>Loại tài nguyên</dt><dd>{{ event.details.resourceType }}</dd></div>
          <div v-if="event.details?.resourceId"><dt>ID tài nguyên</dt><dd><code>{{ event.details.resourceId }}</code></dd></div>
          <div v-if="Array.isArray(event.details?.changedFields) && event.details.changedFields.length">
            <dt>Trường đã đổi</dt><dd>{{ event.details.changedFields.join(', ') }}</dd>
          </div>
        </dl>
        <button v-if="event.details?.parentTraceId && event.details.parentTraceId !== traceId" type="button"
          @click="$emit('select', event.details.parentTraceId)">Xem yêu cầu gốc</button>
        <details v-if="event.details?.items?.length">
          <summary>Kết quả từng mục ({{ event.details.items.length }})</summary>
          <ol class="mcp-item-results">
            <li v-for="(item, index) in event.details.items" :key="index">
              {{ auditOutcomes[item.outcome] || 'Chưa xác định' }}
              <span v-if="item.httpStatus"> · HTTP {{ item.httpStatus }}</span>
              <code v-if="item.operationId"> · {{ item.operationId }}</code>
            </li>
          </ol>
        </details>
      </li>
    </ul>
    <p v-else role="status">Không tìm thấy sự kiện trong phạm vi này.</p>
  </div>

  <p v-if="loading" class="mcp-message" role="status">Đang tải nhật ký…</p>
  <div v-else-if="error" class="mcp-inline mcp-message">
    <p role="alert">Không thể tải nhật ký MCP.</p>
    <button type="button" @click="reload">Thử lại</button>
  </div>
  <ul v-else-if="data?.items.length" class="mcp-list" aria-label="Nhật ký MCP">
    <li v-for="event in data.items" :key="event.id" class="mcp-row">
      <div class="mcp-inline mcp-spread">
        <h3>{{ event.tool || event.operation || 'Sự kiện MCP' }}</h3>
        <span class="mcp-badge" :data-state="event.outcome">{{ auditOutcomes[event.outcome] || 'Chưa xác định' }}</span>
      </div>
      <dl class="mcp-metadata">
        <div><dt>Thời điểm</dt><dd>{{ formatMcpTime(event.createdAt) }}</dd></div>
        <div><dt>Nguồn</dt><dd>{{ auditSources[event.source] || event.source }}</dd></div>
        <div v-if="scope === 'workspace' && event.actorId"><dt>Người thực hiện</dt><dd><code>{{ event.actorId }}</code></dd></div>
        <div v-if="event.clientId"><dt>Ứng dụng</dt><dd><code>{{ event.clientId }}</code></dd></div>
        <div v-if="event.durationMs != null"><dt>Thời lượng</dt><dd>{{ event.durationMs }} ms</dd></div>
      </dl>
      <button type="button" :aria-label="`Xem truy vết ${event.traceId}`" @click="$emit('select', event.traceId)">
        Xem truy vết <code>{{ event.traceId }}</code>
      </button>
    </li>
  </ul>
  <p v-else class="mcp-message" role="status">
    {{ Object.keys(filters).length ? 'Không tìm thấy sự kiện phù hợp.' : 'Chưa có sự kiện MCP trong phạm vi này.' }}
  </p>

  <McpPagination :page="page" :has-next="Boolean(data?.nextCursor)" :loading="loading" @previous="previous" @next="next" />
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { Search, SlidersHorizontal, X } from 'lucide-vue-next';
import { mcpSettingsApi, type McpScope } from '@/api/mcp-settings';
import { useMcpPage, useMcpRead } from '@/composables/use-mcp-settings';
import { auditOutcomes, auditSources, formatMcpTime } from './mcp-labels';
import McpPagination from './McpPagination.vue';

const props = defineProps<{ scope: McpScope; traceId?: string }>();
const emit = defineEmits<{ select: [id: string | null] }>();

const draft = reactive({ from: '', to: '', actorId: '', clientId: '', connectionId: '', source: '', tool: '', operation: '', outcome: '' });
const { data, loading, error, reload, filters, page, apply, next, previous } = useMcpPage(props.scope, mcpSettingsApi.audit);
const advancedFilterCount = computed(() =>
  [draft.from, draft.to, draft.actorId, draft.clientId, draft.connectionId, draft.operation, draft.source]
    .filter(Boolean).length,
);
const activeFilterCount = computed(() =>
  Object.values(draft).filter(Boolean).length || Object.keys(filters.value).length,
);
function quickOutcome(outcome: string) {
  draft.outcome = outcome;
  applyFilters();
}
function resetAuditFilters() {
  Object.assign(draft, { from: '', to: '', actorId: '', clientId: '', connectionId: '', source: '', tool: '', operation: '', outcome: '' });
  applyFilters();
}
const { data: trace, loading: traceLoading, error: traceError, reload: reloadTrace } = useMcpRead(
  () => props.traceId,
  (traceId, signal) => mcpSettingsApi.trace(traceId, props.scope, signal),
);
const traceQuery = ref('');
const copyMessage = ref('');
watch(() => props.traceId, value => {
  traceQuery.value = value ?? '';
  copyMessage.value = '';
}, { immediate: true });

function applyFilters() {
  const { from, to, ...filters } = draft;
  // Dates in this view are displayed in Vietnam time.
  apply({
    ...filters,
    from: from ? `${from}T00:00:00+07:00` : '',
    to: to ? `${to}T23:59:59.999+07:00` : '',
  });
}

function searchTrace() {
  const traceId = traceQuery.value.trim();
  if (!traceId) return;
  if (traceId === props.traceId) reloadTrace();
  else emit('select', traceId);
}

async function copyTrace(traceId: string) {
  try {
    await navigator.clipboard.writeText(traceId);
    if (traceId === props.traceId) copyMessage.value = 'Đã sao chép mã truy vết.';
  } catch {
    if (traceId === props.traceId) copyMessage.value = 'Không thể sao chép tự động. Hãy chọn mã truy vết để sao chép.';
  }
}
</script>
