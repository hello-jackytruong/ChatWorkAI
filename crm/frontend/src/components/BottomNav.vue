<template>
  <v-bottom-navigation
    grow
    :model-value="activeTab"
    color="primary"
    class="mobile-bottom-nav"
    @update:model-value="navigate"
  >
    <v-btn v-for="tab in tabs" :key="tab.path" :value="tab.path">
      <v-icon size="20">{{ tab.icon }}</v-icon>
      <span class="text-caption mt-1">{{ tab.title }}</span>
    </v-btn>
  </v-bottom-navigation>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';

const route = useRoute();
const router = useRouter();

const tabs = [
  { title: 'Chat', icon: 'mdi-message-text-outline', path: '/chat' },
  { title: 'Trợ lý', icon: 'mdi-robot-outline', path: '/assistants' },
  { title: 'Khách hàng', icon: 'mdi-account-group-outline', path: '/contacts' },
  { title: 'Lịch hẹn', icon: 'mdi-calendar-clock-outline', path: '/appointments' },
  { title: 'Tổng quan', icon: 'mdi-view-dashboard-outline', path: '/' },
];

const activeTab = computed(() => {
  if (route.path.startsWith('/assistants')) return '/assistants';
  if (route.path.startsWith('/chat')) return '/chat';
  return tabs.find(t => t.path === route.path)?.path ?? '/chat';
});

function navigate(path: string) {
  router.push(path);
}
</script>

<style scoped>
.mobile-bottom-nav {
  position: fixed !important;
  bottom: 0;
  left: 0;
  right: 0;
  border-top: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff) !important;
  color: var(--ink-2, #475066) !important;
  box-shadow: var(--sh-sm, 0 -2px 10px rgba(20, 26, 36, 0.04)) !important;
  padding-bottom: env(safe-area-inset-bottom);
}
</style>
