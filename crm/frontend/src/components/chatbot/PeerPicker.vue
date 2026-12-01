<script setup lang="ts">
import { ref, watch } from 'vue';
import { api } from '@/api/index';
import { errorText, type Account, type Peer } from '@/api/chatbot';
import type { Conversation } from '@/composables/use-chat';
const props = defineProps<{ accounts: Account[]; kind?: 'user' | 'group'; legend: string }>();
const emit = defineEmits<{ add: [peer: Peer] }>();
const account = ref(''),
  chat = ref(''),
  query = ref(''),
  found = ref<Conversation[]>([]),
  error = ref(''),
  loading = ref(false);
let searchId = 0;
watch(
  () => props.accounts.map((a) => a.id),
  (ids) => {
    if (!ids.includes(account.value)) account.value = ids[0] || '';
  },
  { immediate: true },
);
watch([account, query], () => {
  searchId++;
  found.value = [];
  chat.value = '';
  error.value = '';
  loading.value = false;
});
async function search() {
  if (!account.value) return;
  const version = ++searchId;
  loading.value = true;
  error.value = '';
  try {
    const { data } = await api.get<{ conversations: Conversation[] }>('/conversations', {
      params: { accountId: account.value, search: query.value, limit: 40 },
    });
    if (version === searchId)
      found.value = data.conversations.filter(
        (c) =>
          c.zaloAccount?.id === account.value &&
          !c.isVirtual &&
          c.externalThreadId &&
          (!props.kind || c.threadType === props.kind),
      );
    if (version === searchId && !found.value.length) error.value = 'Không tìm thấy hội thoại phù hợp.';
  } catch (e) {
    if (version === searchId) error.value = errorText(e);
  } finally {
    if (version === searchId) loading.value = false;
  }
}
function add() {
  if (!account.value || !chat.value.trim()) return;
  const selected = found.value.find(c => c.externalThreadId === chat.value.trim());
  const name = selected?.groupName || selected?.contact?.fullName;
  emit('add', { accountId: account.value, chatId: chat.value.trim(), ...(name && { name: name.slice(0,160) }) });
  chat.value = '';
}
</script>
<template>
  <fieldset class="cb-stack">
    <legend>{{ legend }}</legend>
    <div class="cb-grid">
      <label>
        Tài khoản Zalo
        <select v-model="account">
          <option v-for="a in accounts" :key="a.id" :value="a.id">{{ a.name }}</option>
        </select>
      </label>
      <label>
        Tìm hội thoại
        <input
          type="search"
          v-model="query"
          @keydown.enter.prevent="search"
          placeholder="Nhập tên hoặc số điện thoại"
        />
      </label>
    </div>
    <div>
      <button type="button" :disabled="!account || loading" @click="search">
        Tìm trên tài khoản đã chọn
      </button>
    </div>
    <p v-if="error" class="cb-muted" role="status">{{ error }}</p>
    <label v-if="found.length">
      Kết quả
      <select v-model="chat">
        <option value="">Chọn hội thoại</option>
        <option v-for="c in found" :key="c.id" :value="c.externalThreadId">
          {{ c.groupName || c.contact?.fullName || c.externalThreadId }}
        </option>
      </select>
    </label>
    <label>
      ID Zalo của người / nhóm
      <input v-model.trim="chat" placeholder="Chọn kết quả hoặc nhập ID" />
    </label>
    <div>
      <button type="button" :disabled="!account || !chat" @click="add">
        Thêm cho {{ accounts.find((a) => a.id === account)?.name || 'tài khoản' }}
      </button>
    </div>
    <slot />
  </fieldset>
</template>
