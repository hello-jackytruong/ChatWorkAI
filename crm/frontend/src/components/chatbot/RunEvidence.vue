<script setup lang="ts">
import { computed } from 'vue';
import { api } from '@/api/index';
import OperationStatus from './OperationStatus.vue';
import {
  chatbot,
  useOperation,
  pathId,
  dateLabel,
  details,
  stateNames,
  modes,
  permissions,
  type Run,
  type RunStep,
} from '@/api/chatbot';
const props = defineProps<{ run: Run; allowApproval?: boolean; embedded?: boolean }>();
const emit = defineEmits<{ updated: [id: string] }>();
const { run: perform, busy, error, notice } = useOperation();
function approve(op: NonNullable<Run['operations']>[number]) {
  const id = props.run.id;
  void perform(async () => {
    await api.post(chatbot + '/runs/' + pathId(id) + '/operations/' + pathId(op.id) + '/approve', {
      expected: op.detail,
      confirm: true,
    });
    notice.value = 'Đã duyệt thao tác CRM.';
    emit('updated', id);
  });
}
type TraceSource = {
  versionId: string;
  chunkId: string;
  title?: string;
  text?: string;
  unavailable?: boolean;
};
function sources(step: RunStep): TraceSource[] {
  const refs = (step.detail as { sources?: unknown[] } | null)?.sources;
  return Array.isArray(refs)
    ? refs.filter(
        (r): r is TraceSource =>
          !!r &&
          typeof r === 'object' &&
          'versionId' in r &&
          typeof r.versionId === 'string' &&
          'chunkId' in r &&
          typeof r.chunkId === 'string',
      )
    : [];
}
const stepKinds: Record<string, string> = {
  model: 'Model',
  tool: 'Công cụ',
  retrieval: 'Tra tài liệu',
  policy: 'Quyết định',
  context: 'Ngữ cảnh',
  capability: 'Khả năng',
  regression: 'Hồi quy',
};
const stepNames: Record<string, string> = {
  answer: 'Soạn phản hồi',
  judge: 'Đánh giá có nên trả lời',
  eligibility: 'Kiểm tra điều kiện trả lời',
  host_search: 'Truy xuất trước khi gọi model',
  assistant: 'Cấu hình và dữ liệu của trợ lý',
  group_judge: 'Phán xử trong nhóm',
  mcp_crm: 'MCP CRM',
  check_case: 'Kiểm tra ca hồi quy',
};
const reasons: Record<string, string> = {
  generated: 'Đã soạn câu trả lời',
  staff_requested: 'Cần nhân viên xác nhận thêm',
  missing_evidence: 'Thiếu nguồn để trả lời',
  outside_shift: 'Ngoài giờ trực',
  model_silent: 'Model quyết định giữ im lặng',
  scope_revoked: 'Quyền truy cập đã thay đổi',
  tool_denied: 'Công cụ không được phép',
  input_unavailable: 'Tin đầu vào không còn khả dụng',
};
const modelDetails = computed(() => props.run.steps?.filter((s) => s.kind === 'model') ?? []);
const toolCount = computed(() => props.run.steps?.filter((s) => s.kind === 'tool').length ?? 0);
function meta(step: RunStep) {
  return (step.detail || {}) as {
    provider?: string;
    model?: string;
    reasoning?: string;
    server?: string;
    durationMs?: number;
  };
}
function technicalDetails(step: RunStep) {
  const { sources: _sources, ...rest } = (step.detail || {}) as Record<string, unknown>;
  return details(Object.keys(rest).length ? rest : null);
}
const kindNames: Record<string, string> = {
  owner: 'Chat riêng',
  customer: 'Hội thoại khách',
  simulation: 'Mô phỏng',
  replay: 'Chạy lại',
};
</script>
<template>
  <div class="cb-stack run-evidence">
    <div class="run-evidence-heading">
      <h3>Thông tin lượt AI</h3>
      <span v-if="run.mode">{{ modes[run.mode] }}</span>
      <span v-if="run.permission">{{ permissions[run.permission] }}</span>
      <span>{{ modelDetails.length }} lần gọi model · {{ toolCount }} bước công cụ</span>
    </div>
    <p class="cb-muted">
      {{ kindNames[run.kind] || run.kind }} · {{ dateLabel(run.createdAt) }} · {{ run.id }}
    </p>
    <div>
      <strong>{{ stateNames[run.decision] || run.decision }}</strong>
      <span v-if="run.reason" class="cb-muted"> · {{ reasons[run.reason] || run.reason }}</span>
    </div>
    <p v-if="run.evidenceAvailable === false" class="cb-muted">
      Một phần bằng chứng đã bị thu hồi hoặc ngoài phạm vi truy cập.
    </p>
    <details v-if="run.inputs?.length">
      <summary>Tin đã dùng trong lượt ({{ run.inputs.length }})</summary>
      <p v-for="m in run.inputs" :key="m.id" class="cb-body">
        <strong>{{
          m.senderType === 'contact' ? 'Khách' : m.senderType === 'ai_assistant' ? 'Trợ lý' : 'Nhân viên'
        }}</strong>
        ·
        {{ m.content ?? 'Nội dung không còn khả dụng' }}
      </p>
    </details>
    <div v-if="run.input && !embedded">
      <strong>Tin đầu vào</strong>
      <p class="cb-body">{{ run.input }}</p>
    </div>
    <div v-if="run.text && !embedded">
      <strong>Nội dung đã tạo</strong>
      <p class="cb-body">{{ run.text }}</p>
    </div>
    <details v-if="run.revisionId || run.botRevision">
      <summary>Phiên bản cấu hình</summary>
      <p v-if="run.revisionId" class="cb-muted">Trợ lý · {{ run.revisionId }}</p>
      <p v-if="run.botRevision" class="cb-muted">Bot · v{{ run.botRevision }}</p>
    </details>
    <details v-if="run.draft">
      <summary>Bản nháp · {{ stateNames[run.draft.status] || run.draft.status }}</summary>
      <p class="cb-body">Nội dung ban đầu · {{ run.draft.originalText ?? 'Không còn khả dụng' }}</p>
      <p class="cb-body">Nội dung sau chỉnh sửa · {{ run.draft.text ?? 'Không còn khả dụng' }}</p>
      <p v-if="run.draft.approvedBy" class="cb-muted">Người duyệt · {{ run.draft.approvedBy }}</p>
    </details>
    <section v-if="run.deliveries?.length">
      <h3>Giao nhận</h3>
      <article v-for="(d, i) in run.deliveries" :key="i">
        <strong>{{ stateNames[d.status] || d.status }}</strong>
        <p class="cb-body">{{ d.text ?? 'Nội dung không còn khả dụng' }}</p>
        <p class="cb-muted">
          ID Zalo · {{ d.remoteId || 'Chưa có' }} · ID tin CRM · {{ d.messageId || 'Chưa có' }}
        </p>
        <p v-if="d.deliveredAt || d.readAt" class="cb-muted">
          Giao · {{ dateLabel(d.deliveredAt) || 'Chưa có xác nhận' }} · Đọc ·
          {{ dateLabel(d.readAt) || 'Chưa có xác nhận' }}
        </p>
      </article>
    </section>
    <section v-if="run.operations?.length">
      <h3>Thao tác nghiệp vụ</h3>
      <OperationStatus :busy :error :notice />
      <article v-for="op in run.operations" :key="op.id">
        <strong>{{ op.tool }} · {{ op.status }}</strong>
        <small>· {{ op.id }}</small>
        <pre v-if="op.detail">{{ details(op.detail) }}</pre>
        <button
          v-if="allowApproval && op.status === 'proposed' && op.detail && run.kind === 'customer'"
          :disabled="busy"
          @click="approve(op)"
        >
          Duyệt thao tác {{ op.tool }}
        </button>
      </article>
    </section>
    <section v-if="run.steps?.length" class="run-steps">
      <h3>Các bước đã chạy</h3>
      <article v-for="(s, i) in run.steps" :key="i" class="run-step">
        <div class="run-step-title">
          <span>{{ stepKinds[s.kind] || s.kind }}</span>
          <strong>{{ stepNames[s.name] || s.name }}</strong>
          <small>{{ stateNames[s.status] || s.status }}</small>
        </div>
        <p v-if="s.kind === 'model'" class="cb-muted">
          {{
            [
              meta(s).provider,
              meta(s).model,
              meta(s).reasoning,
              meta(s).durationMs != null ? meta(s).durationMs + ' ms' : '',
            ]
              .filter(Boolean)
              .join(' · ')
          }}
        </p>
        <p v-if="s.kind === 'tool' && meta(s).server" class="cb-muted">
          {{
            meta(s).server === 'mcp_crm'
              ? 'Máy chủ MCP CRM'
              : meta(s).server === 'knowledge'
                ? 'Kho tài liệu nội bộ'
                : meta(s).server
          }}
        </p>
        <div v-for="r in sources(s)" :key="r.versionId + '/' + r.chunkId" class="run-source">
          <span v-if="r.unavailable" class="cb-muted"
            >Trích đoạn đã thu hồi hoặc ngoài phạm vi truy cập.</span
          >
          <RouterLink
            v-else
            class="history-link"
            :to="{
              path: '/assistants/documents',
              query: { versionId: r.versionId, chunkId: r.chunkId, returnRunId: run.id },
            }"
          >
            Xem trích đoạn{{ r.title ? ' · ' + r.title : '' }}
          </RouterLink>
        </div>
        <details v-if="technicalDetails(s)">
          <summary>Dữ liệu bước này</summary>
          <pre>{{ technicalDetails(s) }}</pre>
        </details>
      </article>
    </section>
  </div>
</template>
