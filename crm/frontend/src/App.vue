<template>
  <component :is="layout" v-bind="layout === MobileLayout ? { pilot: isPilot } : {}" :class="{ 'crm-pilot': isPilot }">
    <router-view :key="permissionSnapshot" />
  </component>
  <!-- 2026-06-16 — hộp xác nhận HS theme global (thay window.confirm toàn app) -->
  <ConfirmHost />
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import DefaultLayout from '@/layouts/DefaultLayout.vue';
import AuthLayout from '@/layouts/AuthLayout.vue';
import MobileLayout from '@/layouts/MobileLayout.vue';
import ConfirmHost from '@/components/ui/ConfirmHost.vue';
import { useMobile } from '@/composables/use-mobile';
import { useAuthStore } from '@/stores/auth';
import { usePrivacyStore } from '@/stores/privacy';

const route = useRoute();
const router = useRouter();
const { isMobile } = useMobile();
const auth = useAuthStore();
const privacy = usePrivacyStore();

const permissionSnapshot = computed(() => JSON.stringify([auth.user?.id, auth.user?.role, auth.user?.grants]));
let refresh: Promise<void> | undefined;
function refreshPermissions() {
  if (!auth.isAuthenticated || !route.meta.requiresAuth || refresh) return;
  refresh = auth.fetchProfile({ background: true }).then(() => {
    if (!auth.isAuthenticated) return;
    const resource = route.meta.resource as string | undefined;
    const anyGrant = route.meta.anyGrant as ReadonlyArray<readonly [string, string?]> | undefined;
    const manager = route.meta.managerOr === true && auth.isManager;
    if (resource && !manager && !auth.canAccess(resource, route.meta.action as string | undefined) ||
        anyGrant && !anyGrant.some(([key, action]) => auth.canAccess(key, action))) {
      return router.replace('/').then(() => {});
    }
  }).finally(() => { refresh = undefined; });
}
onMounted(() => {
  window.addEventListener('crm:permissions-changed', refreshPermissions);
  window.addEventListener('focus', refreshPermissions);
});
onUnmounted(() => {
  window.removeEventListener('crm:permissions-changed', refreshPermissions);
  window.removeEventListener('focus', refreshPermissions);
});

const isPilot = computed(() => (route.meta?.layout as string) !== 'auth');

const layout = computed(() => {
  const name = (route.meta?.layout as string) || 'default';
  if (name === 'auth') return AuthLayout;
  return isMobile.value ? MobileLayout : DefaultLayout;
});

// Anh chốt 2026-05-22: sau F5 refresh, gọi privacyStore.fetchStatus() để rebuild
// isUnlocked + expiresAt từ HttpOnly cookie. Trước fix: cookie vẫn còn ở browser
// nhưng FE state mặc định isUnlocked=false → bubble blur vẫn hiện → click → bắt
// nhập PIN lại dù session vẫn alive.
watch(
  () => auth.user?.id,
  (uid) => { if (uid) privacy.fetchStatus(true).catch(() => {}); },
  { immediate: true },
);
</script>

<style src="./assets/crm-pilot.css"></style>
