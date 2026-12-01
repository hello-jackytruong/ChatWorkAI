<template>
  <div class="profile-page">
    <div class="page-head">
      <h2 class="page-title">Hồ sơ của tôi</h2>
      <p class="page-desc">Thông tin tài khoản cá nhân của bạn trong tổ chức {{ authStore.user?.orgName }}.</p>
    </div>

    <div v-if="authStore.user" class="profile-card">
      <div class="pc-avatar">
        <div class="avatar-circle">{{ initials }}</div>
      </div>
      <div class="pc-info">
        <div class="pc-row">
          <label>Họ tên</label>
          <div class="pc-value">{{ authStore.user.fullName }}</div>
        </div>
        <div class="pc-row">
          <label>Email</label>
          <div class="pc-value">{{ authStore.user.email }}</div>
        </div>
        <div class="pc-row">
          <label>Vai trò</label>
          <div class="pc-value">
            <span class="role-chip" :class="roleClass">{{ roleLabel }}</span>
          </div>
        </div>
        <div class="pc-row">
          <label>Tổ chức</label>
          <div class="pc-value">{{ authStore.user.orgName }}</div>
        </div>
        <div class="pc-row">
          <label>User ID</label>
          <div class="pc-value muted">{{ authStore.user.id }}</div>
        </div>
      </div>
    </div>

    <div class="actions">
      <button class="btn-ghost" disabled title="Sắp ra mắt">✏ Chỉnh sửa hồ sơ (sắp ra mắt)</button>
      <RouterLink to="/settings/personal/password" class="btn-primary">🔑 Đổi mật khẩu</RouterLink>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useAuthStore } from '@/stores/auth';

const authStore = useAuthStore();

const initials = computed(() => {
  const name = authStore.user?.fullName || authStore.user?.email || '?';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return (parts[0][0] || '?').toUpperCase();
  return (parts[0][0] + (parts[parts.length - 1][0] || '')).toUpperCase();
});

const roleLabel = computed(() => {
  const r = authStore.user?.role;
  if (r === 'owner') return 'Chủ sở hữu';
  if (r === 'admin') return 'Quản trị viên';
  return 'Nhân viên';
});

const roleClass = computed(() => `role-${authStore.user?.role || 'member'}`);
</script>

<style scoped>
.profile-page { max-width: 720px; font-family: inherit; }
.page-head { margin-bottom: 20px; }
.page-title { font-size: 19px; font-weight: 700; color: var(--ink, #141a24); margin: 0 0 4px; }
.page-desc { font-size: 13px; color: var(--ink-3, #6b7488); margin: 0; }

.profile-card {
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
  padding: 20px;
  display: flex;
  gap: 20px;
  margin-bottom: 18px;
}
.pc-avatar { flex-shrink: 0; }
.avatar-circle {
  width: 72px;
  height: 72px;
  border-radius: 50%;
  background: linear-gradient(135deg, var(--brand, #1786be), var(--brand-600, #0f6fa0));
  color: white;
  font-size: 24px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}
.pc-info { flex: 1; display: flex; flex-direction: column; gap: 14px; }
.pc-row { display: flex; align-items: baseline; gap: 16px; flex-wrap: wrap; }
.pc-row label {
  width: 100px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-3, #6b7488);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.pc-value { font-size: 14px; color: var(--ink, #141a24); font-weight: 500; }
.pc-value.muted { font-size: 12px; color: var(--ink-4, #97a0b3); font-family: monospace; }

.role-chip {
  display: inline-block;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
}
.role-chip.role-owner { background: var(--warning-soft, #fdf3e2); color: #92400e; }
.role-chip.role-admin { background: var(--brand-soft, #e4f1f8); color: var(--brand, #1786be); }
.role-chip.role-member { background: var(--success-soft, #e7f7ef); color: #166534; }

.actions { display: flex; gap: 10px; flex-wrap: wrap; }
.btn-ghost,
.btn-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: var(--ui-h-ctrl, 34px);
  padding: 0 14px;
  font-size: 13px;
  font-weight: 600;
  border-radius: var(--ui-r-ctrl, 8px);
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  cursor: pointer;
  font-family: inherit;
  text-decoration: none;
}
.btn-ghost:hover:not(:disabled) { background: var(--surface-3, #f1f4f9); }
.btn-ghost:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-primary { background: var(--brand, #1786be); border-color: var(--brand, #1786be); color: white; }
.btn-primary:hover { background: var(--brand-600, #0f6fa0); }

:global([data-theme="dark"]) .profile-page .role-chip.role-owner { color: #fcd34d; }
:global([data-theme="dark"]) .profile-page .role-chip.role-member { color: #86efac; }

@media (max-width: 767px) {
  .profile-card { flex-direction: column; padding: 16px; gap: 14px; }
}
</style>
