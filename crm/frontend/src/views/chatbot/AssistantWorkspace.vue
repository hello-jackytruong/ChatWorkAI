<script setup lang="ts">
import PilotPageHeader from '@/components/ui/PilotPageHeader.vue';
import '@/assets/chatbot.css';
import { computed, ref, watchPostEffect } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { usePrivacyStore } from '@/stores/privacy';
import { useRoute } from 'vue-router';
const route = useRoute(),
  auth = useAuthStore(),
  privacy = usePrivacyStore();
const manage = computed(() => auth.canAccess('settings', 'edit'));
const navigation = ref<HTMLElement>();
const page = ref<HTMLElement>();
watchPostEffect(() => {
  // This app locks scroll at the root, so limit tab selection scrolling to the nav itself.
  const nav = navigation.value;
  const tab = nav?.querySelector<HTMLElement>('.router-link-exact-active');
  if (nav && tab && route.path) {
    const { left, right } = tab.getBoundingClientRect();
    const bounds = nav.getBoundingClientRect();
    if (left < bounds.left) nav.scrollLeft += left - bounds.left - 12;
    if (right > bounds.right) nav.scrollLeft += right - bounds.right + 12;
  }
  if (page.value && route.fullPath) page.value.scrollTop = 0;
});
const tabs = [
  ['profiles', 'Danh sách'],
  ['skills', 'Kỹ năng'],
  ['documents', 'Tài liệu'],
  ['lessons', 'Đã học'],
  ['bots', 'Bot trực'],
  ['sessions', 'Chat riêng'],
  ['history', 'Lịch sử'],
];
</script>
<template>
  <main class="crm-pilot cb-workspace">
    <PilotPageHeader title="Trợ lý" bar>
      <template v-if="typeof route.query.returnRunId === 'string'" #actions>
        <RouterLink
          class="cb-btn"
          :to="{ path: '/assistants/history', query: { runId: route.query.returnRunId } }"
        >
          Trở lại lượt AI
        </RouterLink>
      </template>
    </PilotPageHeader>
    <nav ref="navigation" class="cb-tabs" aria-label="Quản lý trợ lý">
      <RouterLink
        v-for="[path, label] in tabs.filter((t) => manage || ['sessions', 'history'].includes(t[0]))"
        :key="path"
        :to="{
          path: '/assistants/' + path,
          query: { assistantId: route.query.assistantId, returnRunId: route.query.returnRunId },
        }"
      >
        {{ label }}
      </RouterLink>
    </nav>
    <div
      ref="page"
      class="cb-page"
      :class="{ 'cb-page-history': route.name === 'Chatbot.History' }"
      tabindex="0"
      aria-label="Nội dung trợ lý"
    >
      <RouterView :key="route.fullPath + privacy.isUnlocked + auth.user?.id + manage" />
    </div>
  </main>
</template>
