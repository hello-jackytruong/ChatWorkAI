<script setup lang="ts">
import '@/assets/chatbot.css';
import { computed, ref, watchPostEffect } from 'vue';
import { allowedAssistantPages } from '@/router/chatbot-access';
import { useAuthStore } from '@/stores/auth';
import { usePrivacyStore } from '@/stores/privacy';
import { useRoute } from 'vue-router';
const route = useRoute(),
  auth = useAuthStore(),
  privacy = usePrivacyStore();
const navigation = ref<HTMLElement>();
const page = ref<HTMLElement>();
function isTabActive(tabPath: string) {
  const prefix = '/assistants/' + tabPath;
  return route.path === prefix || route.path.startsWith(prefix + '/');
}
watchPostEffect(() => {
  // This app locks scroll at the root, so limit tab selection scrolling to the nav itself.
  const nav = navigation.value;
  const tab = nav?.querySelector<HTMLElement>('.is-active, .router-link-active');
  if (nav && tab && route.path) {
    const { left, right } = tab.getBoundingClientRect();
    const bounds = nav.getBoundingClientRect();
    if (left < bounds.left) nav.scrollLeft += left - bounds.left - 12;
    if (right > bounds.right) nav.scrollLeft += right - bounds.right + 12;
  }
  if (page.value && route.path) page.value.scrollTop = 0;
});
const visibleTabs = computed(() => allowedAssistantPages(auth.canAccess));
const pageKey = computed(() => JSON.stringify([
  route.name, privacy.isUnlocked, auth.user?.id, auth.user?.role, auth.user?.grants,
]));
</script>
<template>
  <main class="crm-pilot cb-workspace">
    <nav ref="navigation" class="cb-tabs cb-subnav" aria-label="Quản lý trợ lý">
      <RouterLink
        v-for="t in visibleTabs"
        :key="t.path"
        :class="{ 'is-active': isTabActive(t.path) }"
        :to="{
          path: '/assistants/' + t.path,
          ...(typeof route.query.returnRunId === 'string' && {
            query: { returnRunId: route.query.returnRunId },
          }),
        }"
      >
        <v-icon :icon="t.icon" size="16" />
        <span>{{ t.path === 'profiles' ? 'Trợ lý' : t.label }}</span>
      </RouterLink>
      <div v-if="typeof route.query.returnRunId === 'string'" class="cb-subnav-end">
        <RouterLink
          class="cb-btn cb-btn-sm"
          :to="{ path: '/assistants/history', query: { runId: route.query.returnRunId } }"
        >
          ← Trở lại lượt AI
        </RouterLink>
      </div>
    </nav>
    <div
      ref="page"
      class="cb-page"
      :class="{
        'cb-page-history': route.name === 'Chatbot.History' || route.name === 'Chatbot.Sessions',
      }"
      tabindex="0"
      aria-label="Nội dung trợ lý"
    >
      <RouterView :key="pageKey" />
    </div>
  </main>
</template>
