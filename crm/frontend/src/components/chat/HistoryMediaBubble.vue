<script setup lang="ts">
import { onScopeDispose, reactive, watch } from 'vue';
import { api } from '@/api/index';
import { historyMediaLabel, type HistoryMediaEntry } from './history-media';

const props = defineProps<{ messageId: string; kind: string; items: HistoryMediaEntry[]; caption: string }>();
const urls = reactive<Record<number, string>>({});
const loading = reactive<Record<number, boolean>>({});
const failed = reactive<Record<number, boolean>>({});
const requests = new Map<number, AbortController>();

function reset() {
  for (const request of requests.values()) request.abort();
  requests.clear();
  for (const [slot, value] of Object.entries(urls)) {
    URL.revokeObjectURL(value);
    delete urls[Number(slot)];
  }
  for (const slot of Object.keys(loading)) delete loading[Number(slot)];
  for (const slot of Object.keys(failed)) delete failed[Number(slot)];
}
watch(() => props.messageId, reset);
onScopeDispose(reset);

async function open(item: HistoryMediaEntry) {
  if (item.state !== 'ready' || loading[item.slot]) return;
  const request = new AbortController();
  requests.set(item.slot, request);
  failed[item.slot] = false;
  loading[item.slot] = true;
  try {
    const { data } = await api.get<Blob>(
      '/chat/history-media/' + encodeURIComponent(props.messageId) + '/' + item.slot,
      { responseType: 'blob', signal: request.signal },
    );
    if (request.signal.aborted) return;
    if (urls[item.slot]) URL.revokeObjectURL(urls[item.slot]);
    urls[item.slot] = URL.createObjectURL(data);
  } catch {
    if (!request.signal.aborted) failed[item.slot] = true;
  } finally {
    if (!request.signal.aborted) {
      requests.delete(item.slot);
      loading[item.slot] = false;
    }
  }
}
</script>

<template>
  <div class="history-media">
    <div v-for="item in items" :key="item.slot" class="history-media-item">
      <template v-if="item.state === 'ready' && urls[item.slot]">
        <img v-if="item.mime?.startsWith('image/')" :src="urls[item.slot]" :alt="item.name || 'Ảnh'" />
        <video v-else-if="item.mime?.startsWith('video/')" :src="urls[item.slot]" controls playsinline />
        <audio v-else-if="item.mime?.startsWith('audio/')" :src="urls[item.slot]" controls />
        <a v-else :href="urls[item.slot]" :download="item.name || 'tep-zalo'">Tải {{ item.name || 'tệp' }}</a>
      </template>
      <template v-else>
        <span v-if="item.name" class="history-media-name">{{ item.name }}</span>
        <button v-if="item.state === 'ready'" type="button" class="history-media-open" :disabled="loading[item.slot]" @click.stop="open(item)">
          {{ loading[item.slot] ? 'Đang tải…' : failed[item.slot] ? 'Chưa tải được. Thử lại' : historyMediaLabel(kind, item.state) }}
        </button>
        <span v-else>{{ historyMediaLabel(kind, item.state) }}</span>
      </template>
    </div>
    <p v-if="caption" class="history-media-caption">{{ caption }}</p>
  </div>
</template>

<style scoped>
.history-media { display: grid; gap: 6px; }
.history-media-item { display: grid; gap: 3px; font-size: 0.875rem; }
.history-media-name { font-weight: 600; overflow-wrap: anywhere; }
.history-media-open { color: inherit; text-align: left; text-decoration: underline; }
.history-media-caption { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
img, video, audio { display: block; max-width: min(100%, 360px); }
</style>
