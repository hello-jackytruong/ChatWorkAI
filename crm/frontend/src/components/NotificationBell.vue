<template>
  <!-- 2026-06-09 (anh báo menu bar kẹt): v-model để đóng chủ động khi click thông báo → điều hướng. -->
  <v-menu v-model="bellMenu" :offset="8" location="bottom end" :close-on-content-click="false">
    <template #activator="{ props: menuProps }">
      <button type="button" class="nb-trigger" v-bind="menuProps" title="Thông báo" aria-label="Thông báo">
        <v-badge
          :content="notifications.length"
          :model-value="notifications.length > 0"
          color="error"
          offset-x="-2"
          offset-y="-2"
        >
          <v-icon size="18">mdi-bell-outline</v-icon>
        </v-badge>
      </button>
    </template>

    <div class="nb-popover" role="region" aria-label="Danh sách thông báo">
      <div class="nb-head">
        <div class="nb-head-title">
          <v-icon size="16" class="nb-head-ic">mdi-bell-outline</v-icon>
          <span>Thông báo</span>
          <span v-if="notifications.length > 0" class="nb-count">{{ notifications.length }}</span>
        </div>
        <button
          type="button"
          class="nb-refresh"
          title="Tải lại thông báo"
          aria-label="Tải lại thông báo"
          :disabled="loading"
          @click="fetchNotifications"
        >
          <v-icon size="16" :class="{ 'nb-spin': loading }">mdi-refresh</v-icon>
        </button>
      </div>

      <div v-if="notifications.length > 0" class="nb-list">
        <button
          v-for="n in notifications"
          :key="n.id"
          type="button"
          class="nb-item"
          @click="handleClick(n)"
        >
          <span class="nb-item-ic" :class="`tone-${n.type || 'info'}`">
            <v-icon size="17">
              {{ n.type === 'error' ? 'mdi-alert-circle-outline' : n.type === 'warning' ? 'mdi-alert-outline' : 'mdi-information-outline' }}
            </v-icon>
          </span>
          <span class="nb-item-body">
            <span class="nb-item-title">{{ n.title }}</span>
            <span v-if="n.detail" class="nb-item-detail">{{ n.detail }}</span>
          </span>
          <v-icon size="15" class="nb-item-arrow">mdi-chevron-right</v-icon>
        </button>
      </div>

      <div v-else class="nb-empty">
        <span class="nb-empty-ic">
          <v-icon size="22">mdi-bell-check-outline</v-icon>
        </span>
        <div class="nb-empty-title">Không có thông báo mới</div>
        <div class="nb-empty-sub">Mọi cảnh báo vận hành sẽ hiển thị tại đây.</div>
      </div>
    </div>
  </v-menu>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '@/api/index';

interface Notification {
  id: string;
  type: string;
  title: string;
  detail: string;
  priority: string;
}

const notifications = ref<Notification[]>([]);
const loading = ref(false);
const router = useRouter();
const bellMenu = ref(false);
let interval: ReturnType<typeof setInterval>;

async function fetchNotifications() {
  loading.value = true;
  try {
    const res = await api.get('/notifications');
    notifications.value = res.data.notifications || [];
  } catch {
    // silently ignore fetch errors
  } finally {
    loading.value = false;
  }
}

function handleClick(n: Notification) {
  bellMenu.value = false;
  if (n.id === 'unreplied') router.push('/chat');
  else if (n.id.startsWith('apt-')) router.push('/appointments');
  else if (n.id.startsWith('zalo-')) router.push('/zalo-accounts');
  else if (n.id === 'tmr-apts') router.push('/appointments');
}

onMounted(() => {
  fetchNotifications();
  interval = setInterval(fetchNotifications, 60000);
});

onUnmounted(() => clearInterval(interval));
</script>

<style scoped>
.nb-trigger {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.nb-trigger:hover {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink, #141a24);
}

.nb-popover {
  width: min(368px, calc(100vw - 20px));
  max-height: min(440px, 75dvh);
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 12px;
  box-shadow: var(--sh-pop, 0 16px 48px rgba(20, 26, 36, 0.16));
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.nb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 11px 14px;
  border-bottom: 1px solid var(--line, #e7eaf0);
  background: var(--surface-2, #f7f9fc);
}
.nb-head-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 700;
  color: var(--ink, #141a24);
}
.nb-head-ic { color: var(--brand, #1786be); }
.nb-count {
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--brand, #1786be);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.nb-refresh {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-3, #6b7488);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.nb-refresh:hover { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }
.nb-spin { animation: nb-rot 0.8s linear infinite; }
@keyframes nb-rot { to { transform: rotate(360deg); } }

.nb-list {
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.nb-item {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  font-family: inherit;
  transition: background-color 0.12s ease;
}
.nb-item:hover { background: var(--surface-3, #f1f4f9); }

.nb-item-ic {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--brand-soft, #e4f1f8);
  color: var(--brand-700, #0b5880);
}
.nb-item-ic.tone-error {
  background: var(--error-soft, #fdeceb);
  color: var(--error, #f04438);
}
.nb-item-ic.tone-warning {
  background: var(--warning-soft, #fdf3e2);
  color: var(--warning, #f5a524);
}
.nb-item-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.nb-item-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #141a24);
  line-height: 1.35;
}
.nb-item-detail {
  font-size: 12px;
  color: var(--ink-3, #6b7488);
  line-height: 1.4;
}
.nb-item-arrow {
  color: var(--ink-4, #97a0b3);
  margin-top: 6px;
  flex-shrink: 0;
}

.nb-empty {
  padding: 28px 18px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 6px;
}
.nb-empty-ic {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: var(--surface-3, #f1f4f9);
  color: var(--brand, #1786be);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 4px;
}
.nb-empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink, #141a24);
}
.nb-empty-sub {
  font-size: 12px;
  color: var(--ink-3, #6b7488);
}
</style>
