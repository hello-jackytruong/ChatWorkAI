<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '@/api/index';
import { chatbot, pathId, stateNames, useOperation, type Run } from '@/api/chatbot';
import { stageChatbotText } from '@/composables/chatbot-draft-transfer';
import OperationStatus from './OperationStatus.vue';
import RunEvidence from './RunEvidence.vue';

const props = defineProps<{ entry: Run; canManage?: boolean }>();
const oldRun = ref<Run | null>(null);
const newRun = ref<Run | null>(null);
const caseForm = ref({
  expectedVerdict: 'reply',
  requiredText: '',
  forbiddenText: '',
  expectedTool: '',
  expectedSource: '',
});
type CheckStatus = 'pass' | 'fail' | 'unverified';
type Result = { replayId: string; status: CheckStatus; checks: { criterion: string; expected: string; status: CheckStatus }[] };
type SavedCase = { id: string; expectation: Partial<typeof caseForm.value>; result?: Result };
const cases = ref<SavedCase[]>([]);
const criterionNames: Record<string, string> = {
  expectedVerdict: 'Quyết định',
  expectedSource: 'Nguồn',
  expectedTool: 'Công cụ',
  requiredText: 'Ý bắt buộc',
  forbiddenText: 'Ý cần tránh',
};
const statusNames: Record<CheckStatus, string> = { pass: 'Đạt', fail: 'Trượt', unverified: 'Chưa kết luận' };
const casesPath = () => chatbot + '/runs/' + pathId(props.entry.id) + '/cases';
const judge = ref('missed');
const correction = ref('');
const { run, busy, error, notice } = useOperation();
function resetComparison() {
  oldRun.value = newRun.value = null;
  correction.value = '';
}
function compare() {
  const selected = props.entry;
  resetComparison();
  void run(async () => {
    const url = chatbot + '/runs/' + pathId(selected.id) + '/replay';
    const [a, b] = await Promise.all([
      api.post<Run>(url, { revision: 'original' }, { timeout: 120000 }),
      api.post<Run>(url, { revision: 'current' }, { timeout: 120000 }),
    ]);
    oldRun.value = a.data;
    newRun.value = b.data;
    correction.value = b.data.text || '';
  });
}
async function loadCases() {
  const { data } = await api.get<{ items: SavedCase[] }>(casesPath());
  cases.value = data.items ?? [];
}
onMounted(() => void run(loadCases));
function saveCase() {
  void run(async () => {
    const body = Object.fromEntries(Object.entries(caseForm.value).filter(([, value]) => value.trim()));
    const { data } = await api.post<SavedCase>(casesPath(), body);
    cases.value = [data, ...cases.value];
    notice.value = 'Đã lưu ca hồi quy.';
  });
}
function expectedVerdictLabel(criterion: string, value: string | undefined) {
  return criterion === 'expectedVerdict' && value ? stateNames[value] || value : value;
}
function checkCase(saved: SavedCase) {
  void run(async () => {
    const { data } = await api.post<Result>(casesPath() + '/' + pathId(saved.id) + '/run', {}, { timeout: 120000 });
    saved.result = data;
  });
}
function feedback() {
  const selected = props.entry;
  if (!selected?.botId || !selected.threadId) return;
  void run(async () => {
    await api.post(chatbot + '/bots/' + pathId(selected.botId!) + '/feedback', {
      runId: selected.id,
      conversationId: selected.threadId,
      verdict: judge.value,
    });
    notice.value = 'Đã cập nhật phản hồi cho bộ phán xử.';
  });
}
</script>

<template>
  <div class="cb-stack">
    <OperationStatus :busy :error :notice />
    <div class="cb-actions">
      <button data-test="compare" class="primary" :disabled="busy" @click="compare">
        So sánh bản gốc và hiện tại
      </button>
      <RouterLink
        v-if="canManage && entry.assistantId"
        class="cb-btn"
        :to="{
          path: '/assistants/profiles',
          query: { assistantId: entry.assistantId, returnRunId: entry.id },
        }"
      >
        Sửa trợ lý
      </RouterLink>
      <RouterLink v-if="entry.threadId" class="cb-btn" :to="'/chat/' + entry.threadId">
        Mở hội thoại
      </RouterLink>
      <RouterLink
        v-if="canManage"
        class="cb-btn"
        :to="{
          path: '/assistants/lessons',
          query: {
            runId: entry.id,
            assistantId: entry.assistantId,
            threadId: entry.threadId,
          },
        }"
      >
        Soạn bài học
      </RouterLink>
    </div>
    <div v-if="oldRun && newRun" class="cb-grid">
      <section class="cb-card">
        <h3>Mô phỏng · phiên bản gốc</h3>
        <RunEvidence :run="oldRun" />
      </section>
      <section class="cb-card">
        <h3>Mô phỏng · phiên bản hiện tại</h3>
        <RunEvidence :run="newRun" />
      </section>
    </div>
    <details class="cb-stack" :open="oldRun && newRun ? true : undefined">
      <summary>Ca hồi quy</summary>
      <p class="cb-muted">Chạy thử cấu hình hiện tại trên tình huống gốc. Kết quả hiện theo từng tiêu chí.</p>
      <section v-for="saved in cases" :key="saved.id" class="cb-card cb-stack">
        <ul>
          <li v-for="(expected, criterion) in saved.expectation" :key="criterion">
            <strong>{{ criterionNames[criterion] }}:</strong> {{ expectedVerdictLabel(criterion, expected) }}
          </li>
        </ul>
        <div class="cb-actions">
          <button type="button" :disabled="busy" @click="checkCase(saved)">Chạy ca hồi quy</button>
          <strong v-if="saved.result" role="status">Kết quả · {{ statusNames[saved.result.status] }}</strong>
        </div>
        <ul v-if="saved.result">
          <li v-for="check in saved.result.checks" :key="check.criterion">
            {{ criterionNames[check.criterion] }} · {{ statusNames[check.status] }}
          </li>
        </ul>
        <RouterLink
          v-if="saved.result"
          class="bot-inline-link"
          :to="{ path: '/assistants/history', query: { runId: saved.result.replayId } }"
        >
          Xem lượt chạy ca hồi quy
        </RouterLink>
      </section>
      <form class="cb-fields" @submit.prevent="saveCase">
      <div class="cb-grid">
        <label>
          Quyết định mong đợi
          <select v-model="caseForm.expectedVerdict">
            <option v-for="k in ['reply', 'silent', 'needs_staff']" :value="k">
              {{ stateNames[k] }}
            </option>
          </select>
        </label>
        <label>
          Nguồn mong đợi
          <input v-model.trim="caseForm.expectedSource" />
        </label>
        <label>
          Công cụ mong đợi
          <input v-model.trim="caseForm.expectedTool" />
        </label>
        <label>
          Ý bắt buộc
          <input v-model.trim="caseForm.requiredText" />
        </label>
        <label>
          Ý cần tránh
          <input v-model.trim="caseForm.forbiddenText" />
        </label>
      </div>
      <div><button :disabled="busy">Lưu ca hồi quy</button></div>
      </form>
    </details>
    <div v-if="newRun && entry.threadId" class="cb-fields">
      <label>
        Nội dung đính chính
        <textarea v-model="correction" rows="3" />
      </label>
      <div>
        <RouterLink
          v-if="correction.trim()"
          class="cb-btn"
          @click="stageChatbotText('correction', entry.threadId!, correction)"
          :to="{ path: '/chat/' + entry.threadId }"
        >
          Soạn đính chính trong Inbox
        </RouterLink>
      </div>
    </div>
    <form
      v-if="canManage && entry.kind === 'customer' && entry.botId && entry.threadId"
      class="cb-fields"
      @submit.prevent="feedback"
    >
      <label>
        Bộ phán xử
        <select v-model="judge">
          <option value="missed">Bot bỏ lỡ câu hỏi</option>
          <option value="intruded">Bot chen ngang</option>
          <option value="revoke">Thu hồi phản hồi</option>
        </select>
      </label>
      <div><button :disabled="busy">Lưu phản hồi</button></div>
    </form>
  </div>
</template>
