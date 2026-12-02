<template>
  <v-app :theme="vuetifyThemeName" class="smax-app">
    <!-- ════════ TOP NAV — DPLAX teal-navy shell (redesign 2026-06-05, đảo lock Variant A) ════════ -->
    <!-- Gradient teal-navy + monogram HS + wordmark · 7 tab + Báo cáo + Cài đặt · MDI line icon · active HS -->
    <header class="smax-topnav">
      <!-- Brand — logo + tên lấy theo hồ sơ tổ chức (đồng bộ /login, /setup-password) -->
      <RouterLink to="/" class="hs-brand" :title="`${brandName} CRM`">
        <span class="hs-bbox"><img :src="brandLogo" :alt="brandName" @error="onLogoError" /></span>
        <span class="hs-bwm"><span class="hs-b1">{{ brandName }}</span><span class="hs-b2">CRM</span></span>
      </RouterLink>

      <!-- Primary nav tabs -->
      <nav class="nav-tabs">
        <RouterLink
          v-for="tab in visiblePrimaryTabs"
          :key="tab.path"
          :to="tab.path"
          class="nav-tab"
          :class="{ active: isActive(tab) }"
        >
          <v-icon :icon="tab.icon" size="16" class="ic-svg" />{{ tab.label }}
        </RouterLink>

        <!-- Trợ lý AI dropdown — cấu trúc đồng bộ với menu Báo cáo -->
        <v-menu v-if="authStore.canAccess('conversation')" v-model="assistantsMenu" :offset="6" :close-on-content-click="true">
          <template #activator="{ props: act }">
            <button type="button" class="nav-tab" :class="{ active: isAssistantsActive }" v-bind="act">
              <v-icon icon="mdi-robot-outline" size="16" class="ic-svg" />
              <span>Trợ lý</span>
              <v-icon icon="mdi-chevron-down" size="14" class="caret-ic" />
            </button>
          </template>
          <v-list density="compact" min-width="236">
            <v-list-subheader>Trợ lý AI</v-list-subheader>
            <v-list-item v-if="canManageAssistants" to="/assistants/profiles"  :active="isAssistantSubActive('profiles')"  title="Danh sách trợ lý" prepend-icon="mdi-account-cog-outline" />
            <v-list-item v-if="canManageAssistants" to="/assistants/bots"      :active="isAssistantSubActive('bots')"      title="Bot trực"          prepend-icon="mdi-robot-happy-outline" />
            <v-list-item v-if="canManageAssistants" to="/assistants/skills"    :active="isAssistantSubActive('skills')"    title="Kỹ năng"           prepend-icon="mdi-lightning-bolt-outline" />
            <v-list-item                             to="/assistants/documents" :active="isAssistantSubActive('documents')" title="Tài liệu"          prepend-icon="mdi-file-document-outline" />
            <v-list-item v-if="canManageAssistants" to="/assistants/lessons"   :active="isAssistantSubActive('lessons')"   title="Bài học đã học"    prepend-icon="mdi-book-open-page-variant-outline" />
            <v-divider v-if="canManageAssistants" />
            <v-list-item                             to="/assistants/sessions"  :active="isAssistantSubActive('sessions')"  title="Chat riêng"        prepend-icon="mdi-chat-processing-outline" />
            <v-list-item                             to="/assistants/history"   :active="isAssistantSubActive('history')"   title="Lịch sử AI"        prepend-icon="mdi-history" />
          </v-list>
        </v-menu>

        <!-- Báo cáo dropdown — gộp Phân tích + Báo cáo (anh chốt 2026-05-28).
             RBAC: chỉ hiện cho ai có engagement_score (Sale Senior trở lên).
             2026-06-09 (anh báo menu bar kẹt không click được, phải F5): đổi
             open-on-hover → CLICK + v-model điều khiển. Hover race + click item bị
             chặn quyền làm overlay (z-index 2000) kẹt mở, phủ lên nav nuốt click.
             router.afterEach đóng hết menu. -->
        <v-menu v-if="authStore.canAccess('engagement_score')" v-model="reportsMenu" :offset="6" :close-on-content-click="true">
          <template #activator="{ props: act }">
            <button type="button" class="nav-tab" :class="{ active: isReportsActive }" v-bind="act">
              <v-icon icon="mdi-chart-box-outline" size="16" class="ic-svg" />
              <span>Báo cáo</span>
              <v-icon icon="mdi-chevron-down" size="14" class="caret-ic" />
            </button>
          </template>
          <!-- Module Báo cáo 7 màn (2026-06-17) — liệt kê trực tiếp cho dễ vào. -->
          <v-list density="compact" min-width="236">
            <v-list-subheader>Báo cáo</v-list-subheader>
            <v-list-item to="/reports/tong-quan"  title="Tổng quan điều hành"   prepend-icon="mdi-view-dashboard-outline" />
            <v-list-item to="/reports/nick"        title="Vận hành Nick Zalo"    prepend-icon="mdi-cellphone-link" />
            <v-list-item to="/reports/sale"        title="Hiệu suất Sale & Team" prepend-icon="mdi-account-tie-outline" />
            <!-- EE-only: Pipeline (Lead Pool) + Automation report là tính năng Extension.
                 Ẩn ở Community (route /reports/automation do EE inject → CE không có). -->
            <v-list-item v-if="isExtension" to="/reports/pipeline"    title="Pipeline & Lead Pool"  prepend-icon="mdi-filter-variant" />
            <v-list-item v-if="isExtension" to="/reports/automation"  title="Automation & Chăm sóc" prepend-icon="mdi-cog-sync-outline" />
            <v-list-item to="/reports/engagement"  title="Engagement KH"         prepend-icon="mdi-fire" />
            <v-list-item to="/reports/audit"       title="Audit & Sức khỏe HT"   prepend-icon="mdi-shield-check-outline" />
            <v-divider />
            <v-list-item to="/analytics" title="Phân tích nâng cao" prepend-icon="mdi-chart-line" />
          </v-list>
        </v-menu>

        <!-- Cài đặt dropdown -->
        <v-menu v-model="settingsMenu" :offset="6" :close-on-content-click="true">
          <template #activator="{ props: act }">
            <button type="button" class="nav-tab" :class="{ active: isSettingsActive }" v-bind="act">
              <v-icon icon="mdi-cog-outline" size="16" class="ic-svg" />
              <span>Cài đặt</span>
              <v-icon icon="mdi-chevron-down" size="14" class="caret-ic" />
            </button>
          </template>
          <!-- Dropdown = LỐI TẮT (2026-06-10 CEO-review): 7 mục hay dùng, route mới
               đồng bộ sidebar (bỏ /settings/team/* legacy + Tag cũ). Lọc theo grants.
               Đầy đủ menu ở "Xem tất cả cài đặt". -->
          <v-list density="compact" min-width="248">
            <v-list-subheader>Lối tắt hay dùng</v-list-subheader>
            <v-list-item to="/settings/personal/profile" title="Hồ sơ của tôi" prepend-icon="mdi-account-outline" />
            <v-list-item v-if="authStore.canAccess('user')" to="/settings/rbac/users" title="Nhân viên" prepend-icon="mdi-account-group-outline" />
            <v-list-item v-if="authStore.canAccess('permission_group')" to="/settings/rbac/permission-groups" title="Phân quyền" prepend-icon="mdi-shield-account-outline" />
            <v-divider />
            <v-list-item v-if="authStore.canAccess('zalo_account')" to="/settings/channels/zalo" title="Tài khoản Zalo" prepend-icon="mdi-cellphone-link" />
            <v-list-item v-if="authStore.canAccess('settings')" to="/settings/crm/tags-v2" title="Nhãn KH" prepend-icon="mdi-tag-multiple-outline" />
            <v-list-item v-if="authStore.canAccess('settings')" to="/settings/org/system-notifications" title="Thông báo hệ thống" prepend-icon="mdi-bell-cog-outline" />
            <!-- Open-core: extension top-nav shortcuts (empty in Community edition). -->
            <template v-for="sc in eeTopNavShortcuts" :key="sc.to">
              <v-list-item v-if="authStore.canAccess(sc.resource)" :to="sc.to" :title="sc.title" :prepend-icon="sc.icon" />
            </template>
            <v-divider />
            <v-list-item to="/settings" title="Xem tất cả cài đặt" prepend-icon="mdi-cog-outline" />
          </v-list>
        </v-menu>
      </nav>

      <!-- Flexible spacer pushes everything after it to the right edge. -->
      <div class="topnav-spacer" />

      <!-- Global search trigger -->
      <GlobalSearch class="topnav-search" />

      <div class="topnav-actions">
        <!-- Chuyển giao diện Sáng / Tối -->
        <button
          type="button"
          class="icon-btn theme-toggle-btn"
          :title="isDark ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối'"
          :aria-label="isDark ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối'"
          @click="toggleTheme"
        >
          <v-icon size="18">{{ isDark ? 'mdi-weather-sunny' : 'mdi-weather-night' }}</v-icon>
        </button>

        <!-- Quản lý nick Zalo -->
        <RouterLink to="/settings/channels/zalo" class="icon-btn" title="Quản lý nick Zalo" aria-label="Quản lý nick Zalo">
          <v-icon size="18">mdi-cellphone-link</v-icon>
        </RouterLink>

        <NotificationBell class="icon-btn-wrap" />

        <v-menu v-model="userMenu" :offset="6" :close-on-content-click="true">
          <template #activator="{ props: act }">
            <button type="button" class="user-trigger" v-bind="act" :title="authStore.user?.fullName || 'Tài khoản'">
              <Avatar :src="authStore.user?.avatarUrl" :name="authStore.user?.fullName || 'U'" :size="28" :platform="null" />
              <span v-if="authStore.user?.fullName" class="user-short-name">{{ authStore.user.fullName.split(' ').pop() }}</span>
              <v-icon size="14" class="user-caret">mdi-chevron-down</v-icon>
            </button>
          </template>
          <v-list density="compact" min-width="210">
            <v-list-item :title="authStore.user?.fullName || ''" :subtitle="authStore.user?.email || ''" />
            <v-divider />
            <v-list-item to="/settings/personal/profile" title="Hồ sơ" prepend-icon="mdi-account-circle-outline" />
            <v-list-item
              :title="isDark ? 'Giao diện sáng' : 'Giao diện tối'"
              :prepend-icon="isDark ? 'mdi-weather-sunny' : 'mdi-weather-night'"
              @click="toggleTheme"
            />
            <v-divider />
            <v-list-item @click="logout" title="Đăng xuất" prepend-icon="mdi-logout" />
          </v-list>
        </v-menu>
      </div>
    </header>

    <!-- Phase Internal Contact 2-method 2026-05-23 — banner persistent nếu sale chưa setup -->
    <div v-if="showInternalContactBanner" class="ic-banner">
      <span class="ic-banner-icon">⚠</span>
      <div class="ic-banner-text">
        <strong>Bạn đang BỎ LỠ thông báo quan trọng từ CRM!</strong>
        <span class="ic-banner-sub">Khách đồng ý kết bạn, cảnh báo silent 30 ngày, lịch hẹn, daily KPI...</span>
      </div>
      <button class="ic-banner-cta" @click="goSetupInternalContact">⚙ Thiết lập ngay</button>
      <button class="ic-banner-dismiss" @click="dismissInternalContactBanner" title="Ẩn 24h">✕</button>
    </div>

    <!-- ════════ MAIN ════════ -->
    <v-main class="smax-main">
      <slot />
    </v-main>

    <!-- 2026-06-04: Anh chốt gỡ MiniOnboardingIndicator — badge 4/4 hiện đè
         mọi UI gây rối mắt sau khi sale hoàn tất. Sẽ code lại setup 4 bước. -->

    <!-- 2026-06-01: LeadFloatingButton moved → ConversationFilterSidebar (chỉ render trong /chat).
         Floating bottom-right bị bỏ. Sale thấy nút "Nhận khách" trong sidebar cột 1 (expanded card / collapsed icon hộp quà pulse). -->

    <!-- Global toast queue -->
    <ToastContainer />
  </v-app>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, nextTick, watch } from 'vue';
import { useTheme } from 'vuetify';
import { useAppTheme } from '@/composables/use-app-theme';
import { useRoute, RouterLink } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { isExtension } from '@ee/edition';
import { useRouter } from 'vue-router';
import NotificationBell from '@/components/NotificationBell.vue';
import GlobalSearch from '@/components/GlobalSearch.vue';
import ToastContainer from '@/components/ui/ToastContainer.vue';
import Avatar from '@/components/ui/Avatar.vue';
import { fetchPublicBranding } from '@/api/public-branding';
// Open-core: extension top-nav shortcuts (empty in Community edition via @ee stub).
import { eeTopNavShortcuts } from '@ee/nav';
// 2026-06-04: gỡ MiniOnboardingIndicator (Anh chốt code lại setup 4 bước sau)
// LeadFloatingButton moved to ConversationFilterSidebar 2026-06-01
// 2026-06-08: gỡ import api — banner "BỎ LỠ thông báo" đã tắt (checkInternalContactSetup no-op).
const theme = useTheme();
const { isDark, vuetifyThemeName, toggleTheme } = useAppTheme();
watch(vuetifyThemeName, (name) => {
  theme.change(name);
}, { immediate: true });
const route = useRoute();
const authStore = useAuthStore();
const router = useRouter();

// 2026-06-09 (anh báo menu bar kẹt, phải F5) — điều khiển dropdown nav bằng v-model
// + ép đóng HẾT sau mỗi điều hướng (kể cả khi điều hướng bị huỷ/chặn quyền). Dropdown
// Vuetify (z-index 2000) nếu kẹt mở sẽ phủ lên nav (z-index 100) nuốt click → đây là gốc lỗi.
const assistantsMenu = ref(false);
const reportsMenu = ref(false);
const settingsMenu = ref(false);
const userMenu = ref(false);
function closeAllNavMenus() {
  assistantsMenu.value = false;
  reportsMenu.value = false;
  settingsMenu.value = false;
  userMenu.value = false;
}

// 2026-06-23 (anh báo: thao tác 1 lúc ở MỌI module rồi click nav không chuyển được, phải
// F5; hover vẫn hiện href ⇒ KHÔNG phải overlay phủ-hình). GỐC: overlay Vuetify (v-menu/
// v-dialog, z-index 2000) bị KẸT/ORPHAN — activator unmount giữa lúc mở (list re-render,
// đổi route…) để lại overlay + listener "click-outside" ở document → click nav bị nuốt
// (đóng overlay ma thay vì điều hướng). Fix cũ chỉ đóng 3 menu NAV, không dọn overlay từ
// module khác. Đây là DỌN TOÀN CỤC mọi overlay kẹt sau mỗi điều hướng:
//   1) Esc native → Vuetify tự đóng overlay còn mounted (sạch, không lỗi removeChild).
//   2) nextTick xong gỡ orphan DOM còn sót trong .v-overlay-container (component đã unmount
//      nên Vuetify không quản nữa → gỡ an toàn; bọc try/catch chống race).
function sweepStuckOverlays() {
  try {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  } catch { /* no-op */ }
  void nextTick(() => {
    try {
      document
        .querySelectorAll('.v-overlay-container > .v-overlay.v-overlay--active')
        .forEach((el) => el.remove());
    } catch { /* race với Vuetify cleanup — bỏ qua */ }
  });
}

function cleanupAfterNav() {
  closeAllNavMenus();
  sweepStuckOverlays();
}
router.afterEach(() => cleanupAfterNav());
router.onError(() => cleanupAfterNav());

// Phase Internal Contact 2-method 2026-05-23 — banner cho sale chưa setup
// Phase Onboarding v1 redesign 2026-05-24: ẨN banner khi đang ở Dashboard route
// vì OnboardingChecklist đã cover. Banner chỉ nhắc ở các tab khác (Chat, Bạn bè,...).
const IC_BANNER_DISMISS_KEY = 'ic-banner-dismissed-until';
const _showICBannerRaw = ref(false);
const showInternalContactBanner = computed(() => {
  // Hide trên Dashboard — checklist đã hiện
  if (route.path === '/') return false;
  return _showICBannerRaw.value;
});
async function checkInternalContactSetup() {
  // 2026-06-08 (Anh chốt): TẮT banner "Bạn đang BỎ LỠ thông báo quan trọng từ CRM".
  // Lý do: giờ user được tạo bằng SĐT đã verify có Zalo 100% (wizard create-with-zalo),
  // recipient.threadIdInSenderView được điền sẵn lúc tạo → không cần nhắc sale tự vào
  // Cài đặt thiết lập nick liên lạc nội bộ nữa. Giữ lại logic bên dưới (comment) để dễ
  // bật lại nếu sau này cần.
  return;
  // if (!authStore.user) return;
  // const dismissedUntil = Number(localStorage.getItem(IC_BANNER_DISMISS_KEY) || '0');
  // if (dismissedUntil > Date.now()) return;
  // try {
  //   const { data } = await api.get('/me/internal-contact');
  //   if (!data.method || data.recipient?.status !== 'ready') {
  //     _showICBannerRaw.value = true;
  //   }
  // } catch { /* silent */ }
}
function goSetupInternalContact() {
  _showICBannerRaw.value = false;
  router.push('/settings/channels/zalo?tab=internal-contact');
}
function dismissInternalContactBanner() {
  _showICBannerRaw.value = false;
  localStorage.setItem(IC_BANNER_DISMISS_KEY, String(Date.now() + 24 * 60 * 60 * 1000));
}

// Brand lockup trên menu — logo + tên tổ chức (đồng bộ /login, /setup-password).
const DEFAULT_LOGO = '/brand/zalocrm-logo.png';
const brandLogo = ref(DEFAULT_LOGO);
const brandName = ref('DPLAX');
function onLogoError() {
  if (brandLogo.value !== DEFAULT_LOGO) brandLogo.value = DEFAULT_LOGO;
}

onMounted(() => {
  void checkInternalContactSetup();

  fetchPublicBranding()
    .then((b) => {
      if (!b) return;
      brandLogo.value = b.logoUrl || DEFAULT_LOGO;
      brandName.value = b.name || 'DPLAX';
    })
    .catch(() => {});
});

interface NavTab {
  path: string;
  label: string;
  icon: string;
  matchPrefix?: string;
  // RBAC 2026-06-08 — resource cần để thấy tab. Không có resource = luôn hiện.
  resource?: string;
}

// HD-first redesign 2026-05-28 (anh chốt Variant A): 7 primary tabs + 2 dropdown.
// Bỏ: "KH đình trệ" (move vào Dashboard alert), "Phân tích" (gộp Báo cáo dropdown),
//     "Báo cáo" tab riêng (gộp dropdown), Automation legacy dropdown (Marketing thay).
// Icons MDI line stroke-2 (mdi-*-outline) thay emoji để nhất quán + đổi màu theo theme.
const primaryTabs: NavTab[] = [
  { path: '/',                       label: 'Dashboard',   icon: 'mdi-view-dashboard-outline', matchPrefix: '/$' },
  { path: '/chat',                   label: 'Tin nhắn',    icon: 'mdi-message-text-outline', resource: 'conversation' },
  { path: '/friends',                label: 'Bạn bè',      icon: 'mdi-account-multiple-outline', resource: 'friend' },
  { path: '/contacts',               label: 'Khách hàng',  icon: 'mdi-account-outline', resource: 'contact' },
  { path: '/appointments',           label: 'Lịch hẹn',    icon: 'mdi-calendar-outline' },
  { path: '/media',                  label: 'Kho ảnh',     icon: 'mdi-image-multiple-outline', resource: 'media' },
];

// RBAC 2026-06-09 — tab Marketing là module gồm nhiều chức năng. Hiện nếu user có
// quyền BẤT KỲ chức năng nào, và trỏ tới chức năng ĐẦU TIÊN user có quyền (vd Sale
// chỉ có Khối → tab Marketing trỏ thẳng /marketing/blocks). Thứ tự = thứ tự sidebar.
const MARKETING_FUNCTIONS: Array<{ path: string; resource: string }> = [
  { path: '/marketing/triggers',     resource: 'trigger' },
  { path: '/marketing/care-sessions',resource: 'care_session' },
  { path: '/marketing/sequences',    resource: 'sequence' },
  { path: '/marketing/blocks',       resource: 'block' },
  { path: '/marketing/broadcasts',   resource: 'broadcast' },
  { path: '/marketing/lists',        resource: 'customer_list' },
];
const marketingEntry = computed(() =>
  MARKETING_FUNCTIONS.find((f) => authStore.canAccess(f.resource))?.path ?? null,
);

// RBAC 2026-06-08 — chỉ hiện tab user có quyền (Dashboard + Lịch hẹn luôn hiện).
const visiblePrimaryTabs = computed(() => {
  const tabs = primaryTabs.filter((t) => !t.resource || authStore.canAccess(t.resource));
  // Tab Marketing — edition-aware (open-core):
  //  - EE: menu Marketing đầy đủ (triggers/sequences/…); hiện khi có quyền ≥1 chức năng.
  //  - Community: menu Marketing RIÊNG, chỉ Quét nhóm + Tệp khách hàng (route /marketing
  //    chỉ đăng ký khi !isExtension — xem router). KHÔNG dùng marketingEntry (resource EE).
  if (isExtension && marketingEntry.value) {
    tabs.push({
      path: marketingEntry.value,
      label: 'Marketing',
      icon: 'mdi-bullhorn-outline',
      matchPrefix: '/marketing',
    });
  } else if (!isExtension) {
    tabs.push({
      path: '/marketing/group-scan',
      label: 'Marketing',
      icon: 'mdi-bullhorn-outline',
      matchPrefix: '/marketing',
    });
  }
  return tabs;
});
// (2026-06-10) Bỏ showOrgGroup/showCrmGroup — dropdown redesign thành lối tắt phẳng,
// lọc per-item theo grants trực tiếp, không còn subheader nhóm cần gate.

function isActive(tab: NavTab): boolean {
  if (tab.matchPrefix === '/$') return route.path === '/';
  if (tab.matchPrefix) {
    return route.path === tab.matchPrefix || route.path.startsWith(tab.matchPrefix + '/');
  }
  return route.path === tab.path || route.path.startsWith(tab.path + '/');
}
const canManageAssistants = computed(() => authStore.canAccess('settings', 'edit'));
const isAssistantsActive = computed(
  () => route.path === '/assistants' || route.path.startsWith('/assistants/'),
);
function isAssistantSubActive(sub: string): boolean {
  const prefix = '/assistants/' + sub;
  return route.path === prefix || route.path.startsWith(prefix + '/');
}
const isSettingsActive = computed(() =>
  route.path === '/settings' || route.path.startsWith('/settings/'),
);
// Báo cáo dropdown active khi ở /analytics hoặc /reports
const isReportsActive = computed(
  () => route.path.startsWith('/analytics') || route.path.startsWith('/reports'),
);

// Workspace selector đã ẩn ở Variant A 2026-05-28 (single-tenant chưa cần switch).
// Sau này multi-tenant → revert back template + uncomment block dưới.

// Avatar top nav 2026-06-13 — dùng <Avatar/> (ảnh thật + fallback chữ cái), bỏ initials thủ công.
// 2026-06-13 (anh chốt): bỏ chọn theme tối — app luôn theme sáng 'hsLight' (mặc định ở vuetify.ts).

function logout() {
  authStore.logout();
  router.push('/login');
}
</script>

<style scoped>
/* Phase Internal Contact 2-method 2026-05-23 — banner persistent */
.ic-banner {
  display: flex; align-items: center; gap: 14px;
  padding: 10px 20px;
  background: linear-gradient(90deg, #FEF3C7 0%, #FDE68A 100%);
  border-bottom: 1px solid #FCD34D;
  color: #78350F;
  font-size: 13.5px;
}
.ic-banner-icon { font-size: 20px; flex-shrink: 0; }
.ic-banner-text { flex: 1; display: flex; flex-direction: column; gap: 2px; line-height: 1.3; }
.ic-banner-text strong { color: #92400E; font-weight: 700; }
.ic-banner-sub { font-size: 12px; color: #92400E; opacity: 0.85; }
.ic-banner-cta {
  background: #B45309; color: white; border: none;
  padding: 8px 16px; border-radius: 8px;
  font-weight: 700; font-size: 13px; cursor: pointer; font-family: inherit;
  white-space: nowrap;
}
.ic-banner-cta:hover { background: #92400E; }
.ic-banner-dismiss {
  background: transparent; color: #92400E; border: none;
  padding: 8px 10px; cursor: pointer; font-family: inherit;
  font-size: 14px; font-weight: 700;
}
.ic-banner-dismiss:hover { color: #78350F; }

/* Clean Chatwoot-aligned light top bar with DPLAX identity */
.smax-topnav {
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  height: 50px;
  display: flex;
  align-items: center;
  padding: 0 14px;
  gap: 6px;
  flex-shrink: 0;
  position: sticky;
  top: 0;
  z-index: 100;
  border-bottom: 1px solid var(--line, #e7eaf0);
  box-shadow: 0 1px 2px rgba(20, 26, 36, 0.03);
}

/* Brand lockup — monogram HS + wordmark */
.hs-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-right: 10px;
  flex: none;
  text-decoration: none;
  padding: 4px 6px 4px 2px;
  border-radius: 8px;
}
.hs-brand:hover {
  background: var(--surface-2, #f7f9fc);
}
.hs-bbox {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #0e445a 0%, #1786be 100%);
  box-shadow: 0 1px 2px rgba(14, 68, 90, 0.22);
  flex: none;
}
.hs-bbox img { width: 20px; height: auto; display: block; }
.hs-bwm { display: flex; flex-direction: column; line-height: 1.08; white-space: nowrap; }
.hs-b1 { font-size: 13px; font-weight: 750; color: var(--ink, #141a24); letter-spacing: -0.015em; }
.hs-b2 { font-size: 9px; font-weight: 700; letter-spacing: 0.22em; color: var(--brand, #1786be); text-transform: uppercase; }

.nav-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-wrap: nowrap;
  flex-shrink: 0;
}
.nav-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  border-radius: 7px;
  cursor: pointer;
  color: var(--ink-2, #475066);
  font-size: 13px;
  font-weight: 550;
  background: transparent;
  border: none;
  white-space: nowrap;
  text-decoration: none;
  height: 32px;
  line-height: 1;
  position: relative;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.nav-tab .ic-svg { color: var(--ink-3, #6b7488); transition: color 0.14s ease; }
.nav-tab .caret-ic { color: var(--ink-4, #97a0b3); margin-left: -2px; }
.nav-tab:hover { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }
.nav-tab:hover .ic-svg { color: var(--ink-2, #475066); }
.nav-tab.active {
  background: var(--brand-soft, #e4f1f8);
  color: var(--brand-700, #0b5880);
  font-weight: 650;
}
.nav-tab.active .ic-svg { color: var(--brand, #1786be); }

/* HD compact */
@media (max-width: 1280px) {
  .nav-tab { padding: 0 8px; font-size: 12.5px; gap: 5px; }
}
@media (max-width: 1100px) {
  .nav-tab { padding: 0 7px; gap: 4px; }
}

.topnav-spacer { flex: 1; min-width: 8px; }

.topnav-search {
  flex-shrink: 1;
  margin-right: 4px;
}
@media (max-width: 1140px) {
  .topnav-search { display: none; }
}

.topnav-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.icon-btn {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ink-2, #475066);
  text-decoration: none;
  background: transparent;
  border: none;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.icon-btn:hover {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink, #141a24);
}
.icon-btn-wrap {
  color: var(--ink-2, #475066);
}

.user-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 2px 8px 2px 4px;
  margin-left: 2px;
  border-radius: 999px;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface-2, #f7f9fc);
  color: var(--ink, #141a24);
  cursor: pointer;
  font-family: inherit;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.user-trigger:hover {
  background: var(--surface-3, #f1f4f9);
  border-color: var(--ink-4, #97a0b3);
}
.user-short-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-2, #475066);
  max-width: 90px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.user-caret {
  color: var(--ink-4, #97a0b3);
}
@media (max-width: 1280px) {
  .user-short-name { display: none; }
  .user-trigger { padding: 2px 5px 2px 2px; }
}

.smax-main {
  background: var(--smax-grey-100);
}
.smax-main :deep(.v-main__wrap) { min-height: calc(100vh - var(--smax-topnav-h)); }
/* The workspace owns scrolling. Fit it between the actual shell header and mobile navigation. */
.smax-app:has(.cb-workspace) :deep(.v-application__wrap) {
  height: 100dvh;
  min-height: 0;
}
.smax-main:has(.cb-workspace) {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
}
.smax-main:has(.cb-workspace) :deep(.v-main__wrap) {
  height: 100%;
  min-height: 0;
}


/* Vuetify menus rendered from v-menu follow active Light/Dark surface tokens. */
:deep(.v-overlay__content > .v-list) {
  background: var(--surface, var(--smax-bg));
  color: var(--ink, var(--smax-text));
  border: 1px solid var(--line, #e7eaf0);
}
:global([data-theme="dark"]) .ic-banner {
  background: linear-gradient(90deg, rgba(180, 83, 9, 0.25) 0%, rgba(217, 119, 6, 0.20) 100%);
  border-bottom-color: rgba(245, 158, 11, 0.35);
  color: #fde68a;
}
:global([data-theme="dark"]) .ic-banner-text strong,
:global([data-theme="dark"]) .ic-banner-sub,
:global([data-theme="dark"]) .ic-banner-dismiss {
  color: #fde68a;
}
</style>
