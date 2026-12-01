<template>
  <v-app :theme="vuetifyThemeName">
    <OfflineIndicator />

    <!-- Slim mobile app bar (DPLAX / Chatwoot unified shell) -->
    <v-app-bar density="compact" flat class="mobile-app-bar is-hs-shell">
      <div class="d-flex align-center ml-3" style="gap: 8px;">
        <div class="mobile-brand-mark">
          <img src="/brand/zalocrm-logo.png" alt="CRM" class="mobile-brand-img" />
        </div>
        <span class="mobile-brand-title">Zalo CRM</span>
      </div>

      <v-spacer />

      <NotificationBell />
      <v-btn
        icon
        size="small"
        variant="text"
        :title="isDark ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối'"
        :aria-label="isDark ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối'"
        @click="toggleTheme"
      >
        <v-icon size="20">{{ isDark ? 'mdi-weather-sunny' : 'mdi-weather-night' }}</v-icon>
      </v-btn>
      <v-btn icon size="small" variant="text" @click="logout">
        <v-icon size="20">mdi-logout</v-icon>
      </v-btn>
    </v-app-bar>

    <!-- Main content -->
    <v-main class="mobile-main">
      <div class="mobile-main-inner">
        <slot />
      </div>
    </v-main>

    <BottomNav v-if="showBottomNav" />
  </v-app>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useAppTheme } from '@/composables/use-app-theme';
import { useAuthStore } from '@/stores/auth';
import { useRoute, useRouter } from 'vue-router';
import NotificationBell from '@/components/NotificationBell.vue';
import BottomNav from '@/components/BottomNav.vue';
import OfflineIndicator from '@/components/OfflineIndicator.vue';

defineProps<{ pilot?: boolean }>();
const authStore = useAuthStore();
const route = useRoute();
const router = useRouter();
const { isDark, vuetifyThemeName, toggleTheme } = useAppTheme();
const showBottomNav = computed(() => !(route.name === 'Chat' && !!route.params.convId));

function logout() {
  authStore.logout();
  router.push('/login');
}
</script>

<style scoped>
/* Vuetify writes inline layout z-indices. Keep navigation above page tools
   (up to 90) and below the CRM's fixed dialog backdrops (from 100). */
.mobile-app-bar.is-hs-shell,
:deep(.mobile-bottom-nav) {
  z-index: 99 !important;
}

.mobile-app-bar.is-hs-shell {
  background: var(--surface, #ffffff) !important;
  color: var(--ink, #141a24) !important;
  border-bottom: 1px solid var(--line, #e7eaf0);
}
.mobile-brand-mark {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: linear-gradient(135deg, #0e445a 0%, #1786be 100%);
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 1px 2px rgba(14, 68, 90, 0.2);
}
.mobile-brand-img {
  width: 19px;
  height: auto;
  display: block;
}
.mobile-brand-title {
  font-size: 14.5px;
  font-weight: 700;
  letter-spacing: -0.015em;
}
.mobile-main {
  height: 100dvh;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}
.mobile-main:has(.smax-chat-grid, .cb-workspace) {
  overflow: hidden;
}
.mobile-main-inner {
  padding-bottom: calc(64px + env(safe-area-inset-bottom, 0px));
}
.mobile-main-inner:has(.cb-workspace) {
  height: 100%;
  min-height: 0;
}
.mobile-main-inner:has(.smax-chat-grid) {
  padding-bottom: 0;
}
</style>
