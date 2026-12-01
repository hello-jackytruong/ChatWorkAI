<!--
  CommunityMarketingShell — menu Marketing cho bản COMMUNITY (open-core).
  Chỉ gồm chức năng CORE: Quét nhóm + Tệp khách hàng. KHÔNG chứa chức năng EE
  (triggers/sequences/blocks/broadcasts/care…). Route /marketing này chỉ đăng ký
  khi !isExtension (xem router/index.ts) nên KHÔNG đụng shell Marketing của EE.
-->
<template>
  <div class="ce-marketing-shell">
    <aside class="ce-mkt-sidebar">
      <div class="ce-mkt-header">
        <v-icon size="20">mdi-bullhorn-variant-outline</v-icon>
        <span class="ce-mkt-title">Marketing</span>
      </div>
      <nav class="ce-mkt-nav">
        <RouterLink
          v-for="item in navItems"
          :key="item.to"
          :to="item.to"
          class="ce-mkt-link"
          :class="{ 'is-active': isActive(item.to) }"
        >
          <v-icon size="18">{{ item.icon }}</v-icon>
          <span>{{ item.label }}</span>
        </RouterLink>
      </nav>
    </aside>
    <main class="ce-mkt-content">
      <router-view />
    </main>
  </div>
</template>

<script setup lang="ts">
import { useRoute } from 'vue-router';

const route = useRoute();

// Chỉ chức năng core. Phase 2 thêm Tệp khách hàng (/marketing/lists) khi Lists move ra core.
const navItems = [
  { to: '/marketing/group-scan', label: 'Quét nhóm', icon: 'mdi-account-group-outline' },
  { to: '/marketing/lists', label: 'Tệp khách hàng', icon: 'mdi-format-list-bulleted' },
];

function isActive(to: string): boolean {
  return route.path === to || route.path.startsWith(to + '/');
}
</script>

<style scoped>
.ce-marketing-shell {
  display: flex;
  height: calc(100vh - var(--smax-topnav-h, 50px));
  min-height: 0;
  background: var(--surface-2, #f7f9fc);
  color: var(--ink, #141a24);
}
.ce-mkt-sidebar {
  flex: 0 0 220px;
  border-right: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  display: flex;
  flex-direction: column;
  padding: 12px 10px;
}
.ce-mkt-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px 12px;
  font-weight: 700;
  color: var(--ink, #141a24);
  font-size: 14.5px;
  letter-spacing: -0.01em;
}
.ce-mkt-header :deep(.v-icon) { color: var(--brand, #1786be); }
.ce-mkt-nav { display: flex; flex-direction: column; gap: 3px; }
.ce-mkt-link {
  display: flex;
  align-items: center;
  gap: 9px;
  height: var(--ui-h-ctrl, 34px);
  padding: 0 11px;
  border-radius: var(--ui-r-ctrl, 8px);
  color: var(--ink-2, #475066);
  text-decoration: none;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.ce-mkt-link:hover {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink, #141a24);
}
.ce-mkt-link.is-active {
  background: var(--brand-soft, #e4f1f8);
  color: var(--brand, #1786be);
  font-weight: 600;
}
.ce-mkt-content { flex: 1 1 auto; min-width: 0; overflow: auto; }

@media (max-width: 767px) {
  .ce-marketing-shell {
    flex-direction: column;
    height: auto;
    min-height: calc(100dvh - 48px - 56px - env(safe-area-inset-bottom, 0px));
  }
  .ce-mkt-sidebar {
    flex: 0 0 auto;
    border-right: none;
    border-bottom: 1px solid var(--line, #e7eaf0);
    padding: 8px 12px;
  }
  .ce-mkt-header { display: none; }
  .ce-mkt-nav {
    flex-direction: row;
    gap: 6px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .ce-mkt-nav::-webkit-scrollbar { display: none; }
  .ce-mkt-link { height: 32px; padding: 0 12px; }
}
</style>
