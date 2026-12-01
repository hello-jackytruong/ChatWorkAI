<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '@/api/index';
import { chatbot, catalogItems as items, pathId, useOperation, stateNames, type Lesson } from '@/api/chatbot';
import { takeChatbotText } from '@/composables/chatbot-draft-transfer';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
import KnowledgeScope from '@/components/chatbot/KnowledgeScope.vue';
const props = defineProps<{
  assistantId?: string;
  accountId?: string;
  threadId?: string;
  runId?: string;
  draftId?: string;
}>();
const selected = ref<Lesson | null>(null),
  rows = ref<Lesson[]>([]);
const kinds = { fact: 'Kiến thức nghiệp vụ', method: 'Phương pháp', policy: 'Quy tắc nói / im' };
const blank = () => ({
  kind: 'fact' as Lesson['kind'],
  text: '',
  assistantId: props.assistantId || '',
  accountId: props.accountId || '',
  threadId: props.threadId || '',
  runId: props.runId || '',
  draftId: props.draftId || '',
});
const reviewed = ref(false),
  wider = ref(false);
const form = ref(blank()),
  { busy, error, notice, run } = useOperation();
function edit(l?: Lesson) {
  selected.value = l || null;
  reviewed.value = wider.value = false;
  form.value = l
    ? {
        kind: l.kind,
        text: l.text,
        assistantId: l.assistantId || '',
        accountId: l.accountId || '',
        threadId: l.threadId || '',
        runId: l.runId || '',
        draftId: l.draftId || '',
      }
    : blank();
}
async function load() {
  rows.value = await items<Lesson>(
    '/lessons',
    props.assistantId ? { assistantId: props.assistantId } : undefined,
  );
}
onMounted(() =>
  run(async () => {
    await load();
    if (props.runId) {
      const r = (await api.get(chatbot + '/runs/' + pathId(props.runId))).data;
      form.value.assistantId = r.assistantId || '';
      form.value.accountId = r.accountId || '';
      form.value.threadId = r.threadId || '';
    }
    if (props.draftId && props.threadId) {
      const { data } = await api.get(chatbot + '/threads/' + pathId(props.threadId) + '/drafts');
      const d = data.drafts.find((d: { id: string }) => d.id === props.draftId);
      if (d) form.value.text = takeChatbotText('lesson', props.draftId) ?? d.text;
    }
  }),
);
const base = chatbot + '/lessons';
function save() {
  void run(async () => {
    const s = selected.value;
    const { kind, text, runId, draftId, assistantId, accountId, threadId } = form.value;
    const explicitScope = !runId || (wider.value && reviewed.value);
    const data = {
      kind,
      text,
      ...(runId && { runId }),
      ...(draftId && { draftId }),
      ...(explicitScope && {
        assistantId: assistantId || null,
        accountId: accountId || null,
        threadId: threadId || null,
      }),
      ...(runId && explicitScope && { reviewedForSharing: true }),
    };
    const result = s
      ? await api.put(base + '/' + pathId(s.id), { ...data, expectedRevision: s.revision })
      : await api.post(base, data);
    edit(result.data);
    await load();
    notice.value = 'Đã lưu bài học để duyệt.';
  });
}
function lifecycle(op: 'publish' | 'revoke') {
  const s = selected.value;
  if (!s) return;
  if (op === 'revoke' && !window.confirm('Thu hồi bài học này?')) return;
  void run(async () => {
    const { data } = await api.post(base + '/' + pathId(s.id) + '/' + op, { expectedRevision: s.revision });
    edit(data);
    await load();
    notice.value = op === 'publish' ? 'Đã duyệt bài học.' : 'Đã thu hồi bài học.';
  });
}
</script>
<template>
  <div class="cb-layout">
    <section class="cb-card">
      <div class="cb-title">
        <h2>Bài học đã lưu</h2>
        <button @click="edit()">Thêm bài học</button>
      </div>
      <div class="cb-list">
        <button v-for="l in rows" :key="l.id" @click="edit(l)">
          <strong>{{ l.text.slice(0, 110) }}</strong>
          <small>{{ kinds[l.kind] }} · v{{ l.revision }} · {{ stateNames[l.state] || l.state }}</small>
        </button>
      </div>
      <p v-if="!rows.length && !busy" class="cb-muted">Chưa có bài học.</p>
    </section>
    <form class="cb-card cb-fields" @submit.prevent="save">
      <h2>{{ selected ? 'Chi tiết bài học' : 'Soạn bài học' }}</h2>
      <OperationStatus :busy :error :notice />
      <label>
        Loại bài học
        <select v-model="form.kind">
          <option v-for="(label, key) in kinds" :key="key" :value="key">{{ label }}</option>
        </select>
      </label>
      <label>
        Nội dung được phép chia sẻ
        <textarea rows="6" required v-model.trim="form.text" />
      </label>
      <p class="cb-muted">Kiểm tra thông tin cá nhân trong nội dung và chọn phạm vi trước khi duyệt.</p>
      <KnowledgeScope
        :disabled="!!form.runId && !wider"
        v-model:assistant-id="form.assistantId"
        v-model:account-id="form.accountId"
        v-model:thread-id="form.threadId"
      />
      <template v-if="form.runId">
        <label class="cb-check">
          <input type="checkbox" v-model="wider" />
          Chọn lại phạm vi so với lượt gốc
        </label>
        <label v-if="wider" class="cb-check">
          <input required type="checkbox" v-model="reviewed" />
          Tôi đã xem và loại thông tin cá nhân trước khi chia sẻ
        </label>
      </template>
      <div class="cb-grid">
        <label>
          ID lượt nguồn
          <input v-model.trim="form.runId" :disabled="!!selected" />
        </label>
        <label>
          ID bản nháp nguồn
          <input v-model.trim="form.draftId" :disabled="!!selected" />
        </label>
      </div>
      <div class="cb-actions">
        <button class="primary" :disabled="busy || (!!selected && selected.state !== 'draft')">
          Lưu bản nháp
        </button>
        <button
          v-if="selected?.state === 'draft'"
          type="button"
          :disabled="
            busy ||
            form.text !== selected.text ||
            form.kind !== selected.kind ||
            form.assistantId !== (selected.assistantId || '') ||
            form.accountId !== (selected.accountId || '') ||
            form.threadId !== (selected.threadId || '') ||
            form.runId !== (selected.runId || '') ||
            form.draftId !== (selected.draftId || '')
          "
          @click="lifecycle('publish')"
        >
          Duyệt bản đã lưu
        </button>
        <button
          v-if="selected && selected.state !== 'revoked'"
          type="button"
          :disabled="busy"
          @click="lifecycle('revoke')"
        >
          Thu hồi
        </button>
      </div>
    </form>
  </div>
</template>
