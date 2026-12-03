<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '@/api/index';
import { chatbot, pathId, stateNames, useOperation, type Assistant, type ReplyPlan, type ReplyTarget, type Run } from '@/api/chatbot';
import { stageChatbotText } from '@/composables/chatbot-draft-transfer';
import OperationStatus from './OperationStatus.vue';
import RunEvidence from './RunEvidence.vue';
import ReplyPlanPreview from './ReplyPlanPreview.vue';

const props = defineProps<{ entry: Run; canManage?: boolean; canTryDraft?: boolean }>();
const oldRun = ref<Run | null>(null);
const newRun = ref<Run | null>(null);
const caseForm = ref({
  expectedVerdict: '',
  expectedMessageCount: '',
  expectedReaction: '',
  expectedReactionTarget: '',
  expectedMediaCount: '',
  expectedMediaPublication: '',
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
  expectedMessageCount: 'Số tin nhắn',
  expectedReaction: 'Cảm xúc',
  expectedReactionTarget: 'Thứ tự tin khách nhận cảm xúc',
  expectedMediaCount: 'Số tư liệu',
  expectedMediaPublication: 'ID bộ tư liệu',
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
type DraftJob = { operationId: string; status: 'accepted' | 'running' | 'completed' | 'failed'; runId?: string | null; errorCode?: string };
type DraftPreview = { id?: string; decision: string; draftRevision: number; answer: { replyPlan?: ReplyPlan; text?: string }; input: { messages?: ReplyTarget[] } };
const draftJob = ref<DraftJob>();
const draftPreview = ref<DraftPreview>();
const requestLifetime = new AbortController();
onBeforeUnmount(() => requestLifetime.abort());
const options = { signal: requestLifetime.signal };
async function refreshDraftTrial() {
  const operationId = draftJob.value?.operationId;
  if (!operationId) return;
  for (let attempt = 0; attempt < 60 && !requestLifetime.signal.aborted; attempt++) {
    const { data } = await api.get<DraftJob>(chatbot + '/draft-replay-operations/' + pathId(operationId), options);
    draftJob.value = data;
    if (data.status === 'failed') {
      error.value = 'Thử bản nháp thất bại' + (data.errorCode ? ' (' + data.errorCode + ')' : '') + '.';
      return;
    }
    if (data.status === 'completed' && data.runId) {
      draftPreview.value = (await api.get<DraftPreview>(
        chatbot + '/draft-replay-runs/' + pathId(data.runId) + '/trace',
        { ...options, params: { includeContent: 'true' } },
      )).data;
      return;
    }
    if (attempt < 59) await new Promise<void>(resolve => setTimeout(resolve, 2000));
  }
  if (!requestLifetime.signal.aborted) notice.value = 'Lượt thử vẫn đang chạy. Có thể kiểm tra lại kết quả.';
}
function trySavedDraft() {
  const { id, botId, assistantId } = props.entry;
  if (!botId || !assistantId) return;
  void run(async () => {
    draftPreview.value = undefined;
    const { data: assistant } = await api.get<Assistant>(chatbot + '/assistants/' + pathId(assistantId), options);
    draftJob.value = (await api.post<DraftJob>(chatbot + '/bots/' + pathId(botId) + '/draft-replay-operations', {
      originRunId: id,
      expectedRevision: assistant.revision,
      idempotencyKey: crypto.randomUUID(),
    }, options)).data;
    await refreshDraftTrial();
  });
}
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
    const body = Object.fromEntries(Object.entries(caseForm.value).filter(([, value]) => String(value).trim()));
    const { data } = await api.post<SavedCase>(casesPath(), body);
    cases.value = [data, ...cases.value];
    notice.value = 'Đã lưu ca hồi quy.';
  });
}
function expectedVerdictLabel(criterion: string, value: string | undefined) {
  if (criterion === 'expectedReaction' && value) return ({ heart: '❤️ Tim', like: '👍 Thích', none: 'Không có' } as Record<string,string>)[value] || value;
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
      <button
        v-if="canTryDraft && entry.kind === 'customer' && entry.botId && entry.assistantId && entry.threadId"
        type="button"
        :disabled="busy || draftJob?.status === 'accepted' || draftJob?.status === 'running'"
        data-test="try-saved-draft"
        @click="trySavedDraft"
      >
        Thử bản nháp đã lưu
      </button>
      <button
        v-if="draftJob && !draftPreview && draftJob.status !== 'failed'"
        type="button"
        :disabled="busy"
        @click="run(refreshDraftTrial)"
      >
        Kiểm tra kết quả thử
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
    <section v-if="draftPreview" class="cb-card cb-stack" data-test="saved-draft-preview">
      <h3>Thử bản nháp v{{ draftPreview.draftRevision }}</h3>
      <p>{{ stateNames[draftPreview.decision] ?? draftPreview.decision }} · Mô phỏng</p>
      <ReplyPlanPreview
        v-if="draftPreview.answer.replyPlan"
        :plan="draftPreview.answer.replyPlan"
        :targets="draftPreview.input.messages"
        :media-base="draftPreview.id ? chatbot + '/draft-replay-runs/' + pathId(draftPreview.id) + '/media' : undefined"
      />
      <p v-else class="cb-body">{{ draftPreview.answer.text || 'Không có nội dung hiển thị.' }}</p>
    </section>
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
    <details class="cb-subpanel cb-stack" :open="oldRun && newRun ? true : undefined">
      <summary>Ca hồi quy</summary>
      <p class="cb-muted">Chạy thử cấu hình hiện tại trên tình huống gốc. Kết quả hiện theo từng tiêu chí.</p>
      <section v-for="saved in cases" :key="saved.id" class="cb-card cb-stack">
        <ul>
          <li v-for="(expected, criterion) in saved.expectation" :key="criterion">
            <strong>{{ criterionNames[criterion] }}:</strong> {{ expectedVerdictLabel(criterion, expected) }}
          </li>
        </ul>
        <div class="cb-actions">
          <button type="button" class="cb-btn-sm" :disabled="busy" @click="checkCase(saved)">Chạy ca hồi quy</button>
          <strong
            v-if="saved.result"
            role="status"
            class="cb-badge"
            :class="saved.result.status === 'pass' ? 'cb-badge--ok' : saved.result.status === 'fail' ? 'cb-badge--off' : 'cb-badge--warn'"
          >
            Kết quả · {{ statusNames[saved.result.status] }}
          </strong>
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
            <option value="">Không kiểm tra</option>
            <option v-for="k in ['reply', 'silent', 'needs_staff']" :value="k">
              {{ stateNames[k] }}
            </option>
          </select>
        </label>
        <label>Số tin nhắn mong đợi
          <input type="number" min="0" max="10" step="1" name="expectedMessageCount" :value="caseForm.expectedMessageCount"
            @input="caseForm.expectedMessageCount = ($event.target as HTMLInputElement).value" />
        </label>
        <label>Cảm xúc mong đợi
          <select name="expectedReaction" v-model="caseForm.expectedReaction" @change="caseForm.expectedReactionTarget = ''">
            <option value="">Không kiểm tra</option><option value="none">Không có</option>
            <option value="heart">❤️ Tim</option><option value="like">👍 Thích</option>
          </select>
        </label>
        <label>Số tư liệu
          <input type="number" min="0" max="6" step="1" name="expectedMediaCount" v-model="caseForm.expectedMediaCount" />
        </label>
        <label>ID bộ tư liệu <input name="expectedMediaPublication" v-model.trim="caseForm.expectedMediaPublication" /></label>
        <label v-if="caseForm.expectedReaction !== 'none'">Thứ tự tin khách nhận cảm xúc (từ 1)
          <input type="number" min="1" step="1" name="expectedReactionTarget" :value="caseForm.expectedReactionTarget"
            @input="caseForm.expectedReactionTarget = ($event.target as HTMLInputElement).value" />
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
