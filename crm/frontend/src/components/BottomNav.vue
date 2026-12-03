<template>
  <v-bottom-navigation
    grow
    :model-value="activeTab"
    color="primary"
    class="mobile-bottom-nav"
    @update:model-value="navigate"
  >
    <v-btn v-for="tab in tabs" :key="tab.path" :value="tab.path"
      :aria-label="tab.label ?? tab.title" :aria-current="activeTab === tab.path ? 'page' : undefined">
      <v-icon size="20">{{ tab.icon }}</v-icon>
      <span class="bottom-nav-label">{{ tab.title }}</span>
    </v-btn>
  </v-bottom-navigation>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { customerProfilesPath } from '@/api/customer-profiles';
import { useAuthStore } from '@/stores/auth';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

const mainTabs: { title: string; icon: string; path: string; label?: string }[] = [
  { title: 'Chat', icon: 'mdi-message-text-outline', path: '/chat' },
  { title: 'Trợ lý', icon: 'mdi-robot-outline', path: '/assistants' },
  { title: 'Khách hàng', icon: 'mdi-account-group-outline', path: '/contacts' },
  { title: 'Lịch hẹn', icon: 'mdi-calendar-clock-outline', path: '/appointments' },
  { title: 'Tổng quan', icon: 'mdi-view-dashboard-outline', path: '/' },
];
const profilesTab = { title: 'Hồ sơ', label: 'Hồ sơ khách hàng', icon: 'mdi-folder-account-outline', path: customerProfilesPath };
const tabs = computed(() => auth.canAccess('contact', 'access') ? [...mainTabs, profilesTab] : mainTabs);

const activeTab = computed(() => {
  if (route.path === customerProfilesPath) return customerProfilesPath;
  if (route.path.startsWith('/assistants')) return '/assistants';
  if (route.path.startsWith('/chat')) return '/chat';
  if (route.path.startsWith('/contacts/')) return '/contacts';
  return mainTabs.find(t => t.path === route.path)?.path ?? '/chat';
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
.mobile-bottom-nav :deep(.v-btn) {
  flex: 1 1 0;
  min-width: 0;
  padding-inline: 3px;
}
.bottom-nav-label {
  margin-top: 3px;
  text-align: center;
  font-size: 10px;
  line-height: 1.15;
  letter-spacing: normal;
  white-space: normal;
}
</style>
