<template>
  <!-- 2026-06-09 (anh chốt): Nhật ký kiểm soát — ai làm gì với nhân viên (đổi quyền,
       reset mật khẩu, vô hiệu, bàn giao KH). Đọc ActivityLog category='admin'. -->
  <div class="al-wrap">
    <header class="al-head">
      <h1 class="al-title">Nhật ký quản trị</h1>
      <p class="al-sub">Lịch sử thao tác với tài khoản nhân viên — minh bạch nội bộ.</p>
    </header>

    <div class="al-toolbar">
      <div class="al-chips" role="group" aria-label="Lọc hành động">
        <button
          v-for="opt in ACTION_FILTERS"
          :key="opt.value"
          class="al-chip"
          :class="{ active: actionFilter === opt.value }"
          @click="setAction(opt.value)"
        >{{ opt.label }}</button>
      </div>
      <span class="al-count">{{ total }} bản ghi</span>
    </div>

    <div v-if="loading" class="al-loading">Đang tải nhật ký…</div>
    <div v-else-if="logs.length === 0" class="al-empty">
      <v-icon size="36" class="al-empty-icon">mdi-clipboard-text-outline</v-icon>
      <p>Chưa có thao tác nào được ghi lại.</p>
    </div>
    <div v-else class="al-table-wrap">
      <table class="al-table">
        <thead>
          <tr>
            <th class="al-th-time">Thời gian</th>
            <th class="al-th-actor">Người thực hiện</th>
            <th class="al-th-action">Hành động</th>
            <th class="al-th-target">Đối tượng</th>
            <th class="al-th-detail">Chi tiết</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="log in logs" :key="log.id">
            <td class="al-time">{{ fmtTime(log.createdAt) }}</td>
            <td class="al-actor">{{ log.actor?.name || '(hệ thống)' }}</td>
            <td><span class="al-badge" :class="badgeClass(log.action)">{{ actionLabel(log.action) }}</span></td>
            <td class="al-target">{{ log.target?.name || '—' }}</td>
            <td class="al-detail">{{ detailText(log) }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="!loading && total > limit" class="al-pager">
      <button class="al-page-btn" :disabled="offset === 0" @click="prevPage">← Trước</button>
      <span class="al-page-info">{{ offset + 1 }}–{{ Math.min(offset + limit, total) }} / {{ total }}</span>
      <button class="al-page-btn" :disabled="offset + limit >= total" @click="nextPage">Sau →</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { api } from '@/api/index';

interface AuditLog {
  id: string;
  action: string;
  createdAt: string;
  actor: { id: string; name: string } | null;
  target: { id: string; name: string } | null;
  details: Record<string, any>;
}

const ACTION_FILTERS = [
  { value: '', label: 'Tất cả' },
  { value: 'user.handoff', label: '🔄 Bàn giao' },
  { value: 'user.reset_password', label: '🔑 Reset mật khẩu' },
  { value: 'user.deactivate', label: '🚫 Vô hiệu' },
  { value: 'user.assign_permission_group', label: 'Gán nhóm quyền' },
  { value: 'permission_group.update', label: 'Sửa ma trận quyền' },
];
const ACTION_LABELS: Record<string, string> = {
  'user.handoff': 'Bàn giao khách hàng',
  'user.reset_password': 'Đặt lại mật khẩu',
  'user.deactivate': 'Vô hiệu hóa',
  'user.assign_permission_group': 'Gán nhóm quyền',
  'user.assign_department': 'Gán phòng ban',
  'user.assign_team': 'Gán nhóm nhân viên',
  'user.create': 'Tạo nhân viên',
  'user.create_with_zalo': 'Tạo nhân viên qua Zalo',
  'user.update_profile': 'Sửa hồ sơ nhân viên',
  'user.resend_credentials': 'Cấp lại mật khẩu qua Zalo',
  'user.reset_privacy_lock': 'Mở khóa Riêng tư',
  'permission_group.create': 'Tạo nhóm quyền',
  'permission_group.update': 'Sửa ma trận quyền',
  'permission_group.archive': 'Lưu trữ nhóm quyền',
  'permission_group.seed': 'Tạo nhóm quyền mặc định',
  'department.move': 'Chuyển phòng ban',
};

const logs = ref<AuditLog[]>([]);
const total = ref(0);
const limit = ref(50);
const offset = ref(0);
const loading = ref(false);
const actionFilter = ref('');

async function load() {
  loading.value = true;
  try {
    const params: Record<string, string> = { limit: String(limit.value), offset: String(offset.value) };
    if (actionFilter.value) params.action = actionFilter.value;
    const { data } = await api.get('/audit-logs', { params });
    logs.value = data.logs || [];
    total.value = data.total || 0;
  } catch {
    logs.value = [];
  } finally {
    loading.value = false;
  }
}
function setAction(v: string) {
  actionFilter.value = v;
  offset.value = 0;
  load();
}
function nextPage() { offset.value += limit.value; load(); }
function prevPage() { offset.value = Math.max(0, offset.value - limit.value); load(); }

function actionLabel(a: string) { return ACTION_LABELS[a] || a; }
function badgeClass(a: string) {
  if (a === 'user.handoff') return 'b-handoff';
  if (a === 'user.reset_password') return 'b-reset';
  if (a === 'user.deactivate') return 'b-danger';
  return 'b-default';
}
function fmtTime(iso: string) {
  // Hiển thị giờ VN (Asia/Ho_Chi_Minh) — theo chuẩn chung hệ thống.
  try {
    return new Date(iso).toLocaleString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  } catch { return iso; }
}
function detailText(log: AuditLog): string {
  const d = log.details || {};
  if (log.action === 'user.handoff') {
    return `→ ${d.toName || d.toUserId || '?'}: ${d.contacts ?? 0} khách, ${d.nicks ?? 0} nick, ${d.appointments ?? 0} lịch hẹn`;
  }
  if (log.action === 'user.assign_permission_group') {
    return `${d.before?.permissionGroupId ?? 'Chưa gán'} → ${d.after?.permissionGroupId ?? 'Chưa gán'}`;
  }
  return '';
}

onMounted(load);
</script>

<style scoped>
.al-wrap { padding: 4px 0; max-width: 1366px; }
.al-head { margin-bottom: 16px; }
.al-title { font-size: 19px; font-weight: 700; color: var(--ink, #141a24); margin: 0 0 4px; }
.al-sub { font-size: 13px; color: var(--ink-3, #6b7488); margin: 0; }
.al-toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
.al-chips { display: inline-flex; gap: 6px; flex-wrap: wrap; }
.al-chip {
  font-size: 12.5px; font-weight: 550; color: var(--ink-2, #475066); background: var(--surface, #ffffff);
  border: 1px solid var(--line, #e7eaf0); height: var(--ui-h-sm, 30px); padding: 0 12px;
  border-radius: 9999px; cursor: pointer; font-family: inherit;
}
.al-chip:hover { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }
.al-chip.active { background: var(--brand-soft, #e4f1f8); border-color: var(--brand, #1786be); color: var(--brand, #1786be); font-weight: 600; }
.al-count { font-size: 12px; color: var(--ink-3, #6b7488); margin-left: auto; font-variant-numeric: tabular-nums; }
.al-loading, .al-empty {
  text-align: center; padding: 48px 20px; color: var(--ink-3, #6b7488);
  background: var(--surface, #ffffff); border: 1px solid var(--line, #e7eaf0); border-radius: var(--ui-r-card, 12px);
}
.al-empty-icon { display: block; margin: 0 auto 8px; color: var(--ink-4, #97a0b3); }
.al-table-wrap {
  width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch;
  background: var(--surface, #ffffff); border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
}
.al-table { width: 100%; min-width: 720px; border-collapse: collapse; font-size: 13px; }
.al-table th {
  text-align: left; padding: 10px 14px; background: var(--surface-2, #f7f9fc); color: var(--ink-3, #6b7488);
  font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em;
  border-bottom: 1px solid var(--line, #e7eaf0); white-space: nowrap;
}
.al-table td { padding: 10px 14px; border-bottom: 1px solid var(--line-2, #eef1f6); color: var(--ink-2, #475066); }
.al-table tbody tr:last-child td { border-bottom: none; }
.al-table tbody tr:hover td { background: var(--surface-3, #f1f4f9); }
.al-time { color: var(--ink-3, #6b7488); white-space: nowrap; font-variant-numeric: tabular-nums; }
.al-actor, .al-target { font-weight: 600; color: var(--ink, #141a24); }
.al-badge { font-size: 11.5px; font-weight: 600; padding: 2px 9px; border-radius: 6px; white-space: nowrap; }
.b-handoff { background: var(--brand-soft, #e4f1f8); color: var(--brand-700, #0b5880); }
.b-reset { background: var(--warning-soft, #fdf3e2); color: #92400e; }
.b-danger { background: var(--error-soft, #fdeceb); color: #b91c1c; }
.b-default { background: var(--surface-3, #f1f4f9); color: var(--ink-2, #475066); }
.al-detail { color: var(--ink-3, #6b7488); font-size: 12.5px; }
.al-pager { display: flex; align-items: center; justify-content: center; gap: 14px; margin-top: 16px; }
.al-page-btn {
  background: var(--surface, #ffffff); border: 1px solid var(--line, #e7eaf0); color: var(--ink-2, #475066);
  height: var(--ui-h-ctrl, 34px); padding: 0 14px; border-radius: var(--ui-r-ctrl, 8px);
  cursor: pointer; font-size: 13px; font-weight: 600; font-family: inherit;
}
.al-page-btn:hover:not(:disabled) { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }
.al-page-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.al-page-info { font-size: 12.5px; color: var(--ink-3, #6b7488); font-variant-numeric: tabular-nums; }

:global([data-theme="dark"]) .al-wrap .b-handoff { color: #7dd3fc; }
:global([data-theme="dark"]) .al-wrap .b-reset { color: #fcd34d; }
:global([data-theme="dark"]) .al-wrap .b-danger { color: #fca5a5; }
</style>
