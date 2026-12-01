<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '@/api/index';
import { catalogItems as items, chatbot, pathId, useOperation, type Skill } from '@/api/chatbot';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
const rows = ref<Skill[]>([]),
  query = ref(''),
  selected = ref<Skill | null>(null);
const blank = () => ({ name: '', description: '', instructions: '', enabled: true });
const form = ref(blank());
const filtered = computed(() =>
  rows.value.filter((s) => s.name.toLocaleLowerCase('vi').includes(query.value.toLocaleLowerCase('vi'))),
);
const { run, busy, error, notice } = useOperation();
async function load() {
  rows.value = await items<Skill>('/skills');
}
onMounted(() => run(load));
function edit(s?: Skill) {
  selected.value = s || null;
  form.value = s
    ? { name: s.name, description: s.description, instructions: s.instructions, enabled: s.enabled }
    : blank();
}
function save() {
  void run(async () => {
    const s = selected.value;
    if (s)
      await api.put(chatbot + '/skills/' + pathId(s.id), { ...form.value, expectedRevision: s.revision });
    else await api.post(chatbot + '/skills', form.value);
    await load();
    edit(s ? rows.value.find((row) => row.id === s.id) : undefined);
    notice.value = 'Đã lưu kỹ năng.';
  });
}
</script>
<template>
  <div class="cb-layout">
    <section class="cb-card cb-stack">
      <div class="cb-title">
        <h2>Thư viện kỹ năng</h2>
        <button @click="edit()">Thêm mới</button>
      </div>
      <input v-model="query" type="search" aria-label="Lọc kỹ năng" placeholder="Tìm theo tên" />
      <div class="cb-list">
        <button
          v-for="s in filtered"
          :key="s.id"
          :class="{ selected: s.id === selected?.id }"
          @click="edit(s)"
        >
          <strong>{{ s.name }}</strong>
          <small>v{{ s.revision }} · {{ s.enabled ? 'Đang bật' : 'Đã tắt' }}</small>
        </button>
      </div>
      <p v-if="!filtered.length" class="cb-muted">Chưa có kỹ năng phù hợp.</p>
    </section>
    <form class="cb-card cb-fields" @submit.prevent="save">
      <h2>{{ selected ? 'Sửa kỹ năng' : 'Tạo kỹ năng' }}</h2>
      <OperationStatus :error :busy :notice />
      <label>
        Tên kỹ năng
        <input required v-model.trim="form.name" />
      </label>
      <label>
        Mô tả
        <input v-model.trim="form.description" />
      </label>
      <label>
        Hướng dẫn thực hiện
        <textarea v-model="form.instructions" required rows="8" />
      </label>
      <label class="cb-check">
        <input v-model="form.enabled" type="checkbox" />
        Bật kỹ năng
      </label>
      <div><button class="primary" :disabled="busy">Lưu kỹ năng</button></div>
    </form>
  </div>
</template>
