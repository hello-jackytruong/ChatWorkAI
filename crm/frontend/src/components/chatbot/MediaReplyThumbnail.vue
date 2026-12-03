<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { api } from '@/api/index';

const props = defineProps<{ path: string; name: string; kind: 'image' | 'file' }>();
const url = ref('');
const loading = ref(false);
const error = ref(false);
let active = true;
async function load() {
  loading.value = true;
  error.value = false;
  try {
    const { data } = await api.get<Blob>(props.path, { responseType: 'blob' });
    if (!active) return;
    if (props.kind === 'image' && !/^image\/(png|jpeg|webp|gif)$/.test(data.type)) {
      error.value = true;
      return;
    }
    url.value = URL.createObjectURL(data);
  } catch {
    if (active) error.value = true;
  } finally {
    if (active) loading.value = false;
  }
}
onBeforeUnmount(() => {
  active = false;
  if (url.value) URL.revokeObjectURL(url.value);
});
</script>
<template>
  <img v-if="url && kind === 'image'" :src="url" :alt="name" width="112" loading="lazy">
  <a v-else-if="url && kind === 'file'" :href="url" :download="name">Tải tệp</a>
  <button v-else type="button" :disabled="loading" @click="load">{{ loading ? 'Đang tải' : 'Xem tư liệu' }}</button>
  <span v-if="error" role="status">Tư liệu không còn khả dụng</span>
</template>
