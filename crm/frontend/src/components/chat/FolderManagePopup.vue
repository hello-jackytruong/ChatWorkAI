<template>
  <div v-if="modelValue" class="modal-backdrop" @click.self="onClose" @keydown.esc="onClose">
    <div class="modal" role="dialog" aria-labelledby="folder-modal-title" aria-modal="true">

      <!-- Header: chỉ có tabs -->
      <div class="modal-header">
        <div class="tabs" role="tablist">
          <button
            type="button"
            class="tab"
            :class="{ active: activeTab === 'view' }"
            role="tab"
            :aria-selected="activeTab === 'view'"
            @click="activeTab = 'view'"
          ><v-icon size="16">mdi-folder-outline</v-icon> Chọn xem</button>
          <button
            type="button"
            class="tab"
            :class="{ active: activeTab === 'manage' }"
            role="tab"
            :aria-selected="activeTab === 'manage'"
            @click="activeTab = 'manage'"
          ><v-icon size="16">mdi-cog-outline</v-icon> Quản lý</button>
        </div>
        <button class="modal-close" type="button" @click="onClose" aria-label="Đóng">
          <v-icon size="18">mdi-close</v-icon>
        </button>
      </div>

      <!-- ═════════ TAB 1: CHỌN XEM (auto-apply on click) ═════════ -->
      <div v-if="activeTab === 'view'" class="modal-body view-body">

        <!-- Folder gridcards -->
        <div class="view-section">
          <div class="view-section-label"><v-icon size="14">mdi-folder-multiple-outline</v-icon> Theo thư mục</div>
          <div class="folder-grid">
            <!-- ALL card -->
            <button
              type="button"
              class="folder-card"
              :class="{ selected: viewFolderId === null && viewAccountId === null }"
              @click="onApplyFolder(null)"
            >
              <div class="fc-thumb-all"><v-icon size="20" color="white">mdi-earth</v-icon></div>
              <div class="fc-body">
                <div class="fc-name">ALL — Toàn bộ</div>
                <div class="fc-meta">
                  <span class="nk-dot on"></span>{{ allNickCounts.online }} online
                  <span class="nk-sep">·</span>
                  <span class="nk-dot off"></span>{{ allNickCounts.offline }} offline
                </div>
              </div>
            </button>

            <!-- User folders: avatar sale · tên · online/offline (sort theo last name) -->
            <button
              v-for="folder in sortedFolders"
              :key="`view-${folder.id}`"
              type="button"
              class="folder-card"
              :class="{ selected: viewFolderId === folder.id && viewAccountId === null }"
              @click="onApplyFolder(folder.id)"
              :title="folder.name"
            >
              <div class="fc-thumb">
                <template v-if="folder.members.length >= 1">
                  <div class="single" :style="memberAvatarStyle(folder.members[0], 0)">
                    <span v-if="!folder.members[0].avatarUrl">{{ initials(folder.members[0].displayName) }}</span>
                  </div>
                </template>
                <template v-else>
                  <div class="single empty">?</div>
                </template>
              </div>
              <div class="fc-body">
                <div class="fc-name">{{ folder.name }}</div>
                <div class="fc-meta">
                  <span class="nk-dot on"></span>{{ nickCounts(folder.members).online }} online
                  <span class="nk-sep">·</span>
                  <span class="nk-dot off"></span>{{ nickCounts(folder.members).offline }} offline
                </div>
              </div>
            </button>
          </div>
        </div>

        <!-- Nick scroll list -->
        <div class="view-section">
          <div class="view-section-label"><v-icon size="14">mdi-account-outline</v-icon> Hoặc chọn 1 nick</div>
          <div class="nick-search">
            <span class="ic"><v-icon size="15">mdi-magnify</v-icon></span>
            <input v-model="viewNickSearch" type="text" placeholder="Tìm nick..." />
            <button v-if="viewNickSearch" type="button" class="ns-clear" @click="viewNickSearch = ''" aria-label="Xoá tìm kiếm">
              <v-icon size="14">mdi-close</v-icon>
            </button>
          </div>
          <div class="nick-pickbox">
            <div v-if="loadingAccounts" class="nick-empty">Đang tải nick...</div>
            <div v-else-if="filteredAllAccounts.length === 0" class="nick-empty">
              {{ viewNickSearch ? `Không tìm thấy nick "${viewNickSearch}"` : 'Chưa có nick Zalo nào' }}
            </div>
            <div
              v-for="acc in filteredAllAccounts"
              :key="`np-${acc.id}`"
              class="nick-pick-rowwrap"
            >
              <button
                type="button"
                class="nick-pick-row"
                :class="{ selected: viewAccountId === acc.id && viewFolderId === null }"
                @click="onApplyAccount(acc.id)"
              >
                <img v-if="acc.avatarUrl" :src="acc.avatarUrl" class="np-avatar-img" :alt="acc.displayName || ''" />
                <div v-else class="np-avatar" :style="{ background: accountGradient(acc.id) }">{{ initials(acc.displayName) }}</div>
                <div class="np-body">
                  <div class="np-name">{{ acc.displayName || 'Chưa đặt tên' }}</div>
                  <div class="np-sub">
                    <span class="status-dot" :class="{ off: (acc.liveStatus || acc.status) !== 'connected' }"></span>
                    {{ (acc.liveStatus || acc.status) === 'connected' ? 'Active' : 'Offline' }}<span v-if="acc.phone"> · {{ acc.phone }}</span>
                  </div>
                </div>
                <div v-if="viewAccountId === acc.id && viewFolderId === null" class="np-check">✓</div>
              </button>
              <!-- 2026-06-11: nút nhanh per-nick (port main): Sync danh bạ / Sync lịch sử /
                   Kết nối lại / Đăng nhập QR. Mờ theo liveStatus cho nhất quán. -->
              <div class="np-actions" @click.stop>
                <button type="button" class="np-act" title="Sync danh bạ" @click="onSyncContacts(acc.id)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/></svg>
                </button>
                <button type="button" class="np-act" title="Sync lịch sử chat" :disabled="(acc.liveStatus || acc.status) !== 'connected'" @click="onSyncHistory(acc.id)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                </button>
                <button type="button" class="np-act" title="Kết nối lại" :disabled="(acc.liveStatus || acc.status) === 'connected'" @click="onReconnect(acc.id)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg>
                </button>
                <button type="button" class="np-act" title="Đăng nhập QR" :disabled="(acc.liveStatus || acc.status) === 'connected'" @click="onQRLogin(acc.id)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>
                </button>
              </div>
            </div>
          </div>
        </div>

      </div>

      <!-- ═════════ TAB 2: QUẢN LÝ ═════════ -->
      <div v-else class="modal-body manage-body" :class="{ 'mobile-editing': mobileEditing }">

        <!-- LEFT: folder list -->
        <div class="ml-list">
          <div class="ml-list-label">Thư mục hiện có ({{ folders.length }})</div>

          <button
            v-for="folder in sortedFolders"
            :key="folder.id"
            type="button"
            class="ml-folder-item"
            :class="{ selected: selectedFolderId === folder.id }"
            @click="selectFolder(folder.id)"
          >
            <div class="ml-thumb">
              <template v-if="folder.members.length >= 2">
                <div class="av av-0" :style="memberAvatarStyle(folder.members[0], 0)">
                  <span v-if="!folder.members[0].avatarUrl">{{ initials(folder.members[0].displayName) }}</span>
                </div>
                <div class="av av-1" :style="memberAvatarStyle(folder.members[1], 1)">
                  <span v-if="!folder.members[1].avatarUrl">{{ initials(folder.members[1].displayName) }}</span>
                </div>
              </template>
              <template v-else-if="folder.members.length === 1">
                <div class="single" :style="memberAvatarStyle(folder.members[0], 0)">
                  <span v-if="!folder.members[0].avatarUrl">{{ initials(folder.members[0].displayName) }}</span>
                </div>
              </template>
              <template v-else>
                <div class="single empty">?</div>
              </template>
            </div>
            <div class="ml-body">
              <div class="ml-name">{{ folder.name }}</div>
              <div class="ml-sub">{{ folder.members.length }} nick chăm</div>
            </div>
            <div class="ml-count">{{ folder.totalCount }}</div>
          </button>

          <button class="ml-create-btn" type="button" @click="startCreate">
            <span>＋</span> Tạo thư mục mới
          </button>

          <!-- Mục 2: nút nhỏ gọn tự tạo thư mục theo nick — tooltip rê chuột -->
          <button
            class="ml-sync-btn"
            type="button"
            :disabled="syncing"
            title="Tự tạo một thư mục cho mỗi người dùng có nick Zalo, gom các nick của họ. Đồng bộ thông minh — không xoá thư mục bạn đã chỉnh tay."
            @click="onSyncByOwner"
          >
            <svg v-if="!syncing" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17v-6h-6"/><path d="M21 7a9 9 0 0 0-15-3M3 17a9 9 0 0 0 15 3"/></svg>
            <span v-else class="ml-sync-spin">⟳</span>
            {{ syncing ? 'Đang cập nhật…' : 'Cập nhật thư mục theo nick' }}
          </button>
          <div v-if="syncMsg" class="ml-sync-msg">{{ syncMsg }}</div>
        </div>

        <!-- RIGHT: nick grid + edit -->
        <div class="ml-edit">
          <button type="button" class="ml-mobile-back" @click="mobileEditing = false">
            <v-icon size="16">mdi-arrow-left</v-icon> Danh sách thư mục
          </button>
          <div v-if="!editingFolder && !creating" class="ml-empty">
            <div class="ml-empty-icon"><v-icon size="42">mdi-folder-open-outline</v-icon></div>
            <div class="ml-empty-title">Chọn 1 thư mục bên trái</div>
            <div class="ml-empty-sub">hoặc tạo mới để bắt đầu</div>
          </div>

          <template v-else>
            <div class="ml-edit-head">
              <div class="ml-name-input">
                <label for="folder-name-input">Tên thư mục</label>
                <input
                  id="folder-name-input"
                  type="text"
                  v-model="formName"
                  placeholder="Vd: Hot leads, B2B Extension..."
                  maxlength="64"
                />
              </div>
              <button v-if="editingFolder" type="button" class="ml-delete-btn" @click="onDeleteFolder">
                <v-icon size="15">mdi-trash-can-outline</v-icon> Xoá
              </button>
            </div>

            <div class="ml-nick-section-head">
              <div class="title">
                <span>Chọn nick thuộc thư mục</span>
                <span class="selected-count">{{ formAccountIds.size }} đã chọn</span>
              </div>
              <div class="ml-nick-controls">
                <!-- Mục 3: lọc nick grid theo user -->
                <select v-model="nickOwnerFilter" class="ml-owner-select">
                  <option value="all">Tất cả người dùng</option>
                  <option v-for="o in ownerOptions" :key="o.id" :value="o.id">{{ o.name }}</option>
                </select>
                <div class="ml-nick-search">
                  <span class="ic"><v-icon size="15">mdi-magnify</v-icon></span>
                  <input v-model="nickSearch" type="text" placeholder="Tìm nick..." />
                </div>
              </div>
            </div>

            <div v-if="loadingAccounts" class="ml-loading">Đang tải nick...</div>
            <div v-else-if="filteredAccounts.length === 0" class="ml-loading">
              {{ nickSearch ? `Không tìm thấy nick "${nickSearch}"` : 'Chưa có nick Zalo nào' }}
            </div>
            <div v-else class="nick-grid">
              <button
                v-for="acc in filteredAccounts"
                :key="acc.id"
                type="button"
                class="nick-card"
                :class="[nickStateClass(acc), { selected: formAccountIds.has(acc.id) }]"
                @click="toggleAccount(acc.id)"
              >
                <div class="nick-check"><span v-if="formAccountIds.has(acc.id)">✓</span></div>
                <div class="nick-head">
                  <img v-if="acc.avatarUrl" :src="acc.avatarUrl" class="nick-avatar-img" :alt="acc.displayName || ''" />
                  <div v-else class="nick-avatar" :style="{ background: accountGradient(acc.id) }">{{ initials(acc.displayName) }}</div>
                  <div class="nick-id">
                    <div class="nick-name" :title="acc.displayName || ''">{{ acc.displayName || 'Chưa đặt tên' }}</div>
                    <div class="nick-phone">{{ acc.phone || '— chưa có SĐT' }}</div>
                  </div>
                </div>
                <div class="nick-foot">
                  <span class="nick-status" :class="nickStateClass(acc)">
                    <span class="dot"></span>{{ nickStateLabel(acc) }}
                  </span>
                  <span v-if="acc.owner" class="nick-owner" :title="acc.owner.fullName || acc.owner.email">{{ lastWord(acc.owner.fullName || acc.owner.email) }}</span>
                </div>
              </button>
            </div>
          </template>
        </div>

      </div>

      <!-- ═════════ FOOTER ═════════ -->
      <!-- Tab 1 không cần footer (auto-apply on click). Tab 2 có footer Save -->
      <div v-if="activeTab === 'manage'" class="modal-footer">
        <div class="mf-status">
          <template v-if="editingFolder || creating">
            <strong>{{ formAccountIds.size }} nick</strong> sẽ gom vào
            <strong v-if="formName.trim()">{{ formName }}</strong>
            <span v-else class="muted">(chưa đặt tên)</span>
          </template>
          <template v-else>
            <span class="muted">Chưa chọn thư mục</span>
          </template>
        </div>
        <div class="mf-actions">
          <button class="btn" type="button" @click="onClose">Đóng</button>
          <button
            class="btn primary"
            type="button"
            :disabled="!canSave || saving"
            @click="onSave"
          >
            <v-icon v-if="!saving" size="15">mdi-content-save-outline</v-icon>
            <span v-if="saving">Đang lưu...</span>
            <span v-else-if="creating">Tạo thư mục</span>
            <span v-else>Lưu thay đổi</span>
          </button>
        </div>
      </div>

    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import type { AccountFolder } from '@/composables/use-inbox-filters';
import { useZaloAccounts, type ZaloAccount } from '@/composables/use-zalo-accounts';
import { api } from '@/api/index';
import { describeHistoryOperation, useZaloHistorySync } from '@/composables/use-zalo-history-sync';
import { useToast } from '@/composables/use-toast';

const toast = useToast();

const props = defineProps<{
  modelValue: boolean;
  filters: any;
  allAccountsCount?: number;
  totalUnread?: number;
  currentAccountId?: string | null;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  'view-applied': [payload: { folderId: string | null; accountId: string | null }];
}>();

const { accounts, fetchAccounts } = useZaloAccounts();

// ─── Nút nhanh per-nick (port main 2026-06-11) ──────────────────────────────
async function onSyncContacts(id: string) {
  try {
    await api.post(`/zalo-accounts/${id}/sync-contacts`);
    toast.push('Đồng bộ danh bạ thành công', 'success');
    await fetchAccounts();
  } catch (e: any) {
    const m = e.response?.data?.error || e.message;
    toast.push(/429|giới hạn/i.test(m) ? m : 'Đồng bộ danh bạ thất bại: ' + m, 'error');
  }
}
const historySync = useZaloHistorySync(operation => {
  if (operation.status !== 'pending') {
    toast.push(describeHistoryOperation(operation), operation.status === 'completed' ? 'success' : 'warning');
  }
});
async function onSyncHistory(id: string) {
  try {
    const operation = await historySync.start(id);
    if (operation?.status === 'pending') toast.push('Đang đồng bộ lịch sử chat.', 'success');
  } catch (e: any) {
    toast.push('Đồng bộ lịch sử chat thất bại: ' + e.message, 'error');
  }
}
async function onReconnect(id: string) {
  try {
    await api.post(`/zalo-accounts/${id}/reconnect`);
    toast.push('Đang kết nối lại nick…', 'success');
    await fetchAccounts();
  } catch (e: any) {
    toast.push('Kết nối lại thất bại: ' + (e.response?.data?.error || e.message), 'error');
  }
}
async function onQRLogin(id: string) {
  try {
    await api.post(`/zalo-accounts/${id}/login`);
    toast.push('Đã khởi tạo QR — mở Cài đặt → Tài khoản Zalo để quét', 'success');
  } catch (e: any) {
    toast.push('Khởi tạo QR thất bại: ' + (e.response?.data?.error || e.message), 'error');
  }
}
const loadingAccounts = ref(false);

// Default to "view" tab — daily use case
const activeTab = ref<'view' | 'manage'>('view');

const folders = computed<AccountFolder[]>(() => props.filters.folders.value);

// Sắp xếp theo "tên" (last name = từ cuối của tên thư mục, vd "Phạm Chí Thanh" → "Thanh").
// Tên thư mục = fullName của owner (xem sync-by-owner) nên đây là cách sort kiểu VN.
function lastNameKey(name: string): string {
  const parts = (name || '').trim().split(/\s+/);
  return (parts[parts.length - 1] || '').toLocaleLowerCase('vi');
}
const sortedFolders = computed<AccountFolder[]>(() =>
  [...folders.value].sort((a, b) => {
    const cmp = lastNameKey(a.name).localeCompare(lastNameKey(b.name), 'vi');
    return cmp !== 0 ? cmp : (a.name || '').localeCompare(b.name || '', 'vi');
  })
);

// Đếm nick online/offline trong 1 folder (online = status 'connected', khớp nick rows).
function nickCounts(members: Array<{ status: string }>): { online: number; offline: number } {
  let online = 0;
  for (const m of members) if (m.status === 'connected') online++;
  return { online, offline: members.length - online };
}
// Card ALL: gộp online/offline toàn bộ nick (ưu tiên liveStatus realtime).
const allNickCounts = computed(() => {
  let online = 0;
  for (const a of accounts.value) {
    if ((((a as any).liveStatus ?? a.status) as string) === 'connected') online++;
  }
  return { online, offline: accounts.value.length - online };
});

// ─── TAB 1: VIEW state ───────────────────────────────
const viewFolderId = ref<string | null>(null);
const viewAccountId = ref<string | null>(null);
const viewNickSearch = ref('');

const filteredAllAccounts = computed<ZaloAccount[]>(() => {
  const q = viewNickSearch.value.trim().toLowerCase();
  const list = q
    ? accounts.value.filter((a) =>
        (a.displayName || '').toLowerCase().includes(q) ||
        (a.phone || '').toLowerCase().includes(q)
      )
    : accounts.value;
  // Pin currently selected nick to top
  const selectedId = viewAccountId.value;
  if (!selectedId) return list;
  return [...list].sort((a, b) => {
    if (a.id === selectedId) return -1;
    if (b.id === selectedId) return 1;
    return 0;
  });
});

function onApplyFolder(id: string | null) {
  // Click folder → folder view (mutually exclusive with nick)
  viewFolderId.value = id;
  viewAccountId.value = null;
  emit('view-applied', { folderId: id, accountId: null });
  emit('update:modelValue', false);
}

function onApplyAccount(id: string) {
  // Click nick → single-nick view (clears folder)
  viewFolderId.value = null;
  viewAccountId.value = id;
  emit('view-applied', { folderId: null, accountId: id });
  emit('update:modelValue', false);
}

// ─── TAB 2: MANAGE state ─────────────────────────────
const selectedFolderId = ref<string | null>(null);
const creating = ref(false);
const mobileEditing = ref(false);
const formName = ref('');
const formAccountIds = ref<Set<string>>(new Set());
const nickSearch = ref('');
const saving = ref(false);

const editingFolder = computed<AccountFolder | null>(() => {
  if (!selectedFolderId.value) return null;
  return folders.value.find((x) => x.id === selectedFolderId.value) || null;
});

// 2026-06-11 (mục 3) — lọc nick grid theo user (owner). Dropdown phía trên grid.
const nickOwnerFilter = ref<string>('all');
const ownerOptions = computed(() => {
  const map = new Map<string, string>();
  for (const a of accounts.value) {
    const oid = (a as any).ownerUserId ?? a.owner?.id;
    if (oid && !map.has(oid)) map.set(oid, a.owner?.fullName || a.owner?.email || 'Không tên');
  }
  return Array.from(map.entries())
    .map(([id, name]) => ({ id, name }))
    .sort((x, y) => x.name.localeCompare(y.name));
});

const filteredAccounts = computed<ZaloAccount[]>(() => {
  const q = nickSearch.value.trim().toLowerCase();
  const owner = nickOwnerFilter.value;
  return accounts.value.filter((a) => {
    if (owner !== 'all') {
      const oid = (a as any).ownerUserId ?? a.owner?.id;
      if (oid !== owner) return false;
    }
    if (!q) return true;
    return (
      (a.displayName || '').toLowerCase().includes(q) ||
      (a.phone || '').toLowerCase().includes(q)
    );
  });
});

// Trạng thái nick → class viền + nhãn (atlas v2). connected=online, qr_pending=pending, còn lại=offline.
function nickStateClass(a: ZaloAccount): string {
  const s = (a as any).liveStatus ?? a.status;
  if (s === 'connected') return 'is-online';
  if (s === 'qr_pending') return 'is-pending';
  return 'is-offline';
}
function nickStateLabel(a: ZaloAccount): string {
  const s = (a as any).liveStatus ?? a.status;
  if (s === 'connected') return 'Online';
  if (s === 'qr_pending') return 'Chờ đăng nhập';
  return 'Offline';
}

// ─── Mục 2: nút Cập nhật thư mục theo nick (sync-by-owner) ───────────────
const syncing = ref(false);
const syncMsg = ref('');
async function onSyncByOwner() {
  if (syncing.value) return;
  syncing.value = true;
  syncMsg.value = '';
  try {
    const r = await props.filters.syncFoldersByOwner();
    syncMsg.value = `Đã tạo ${r.createdFolders} thư mục, thêm ${r.addedMembers} nick (${r.ownersWithNicks} người dùng có nick).`;
    setTimeout(() => { syncMsg.value = ''; }, 6000);
  } catch {
    syncMsg.value = 'Cập nhật thất bại, vui lòng thử lại.';
  } finally {
    syncing.value = false;
  }
}

const canSave = computed(() => {
  if (!formName.value.trim()) return false;
  if (creating.value) return true;
  if (!editingFolder.value) return false;
  const existingIds = new Set(editingFolder.value.members.map((m) => m.id));
  const sameMembers =
    existingIds.size === formAccountIds.value.size &&
    [...formAccountIds.value].every((id) => existingIds.has(id));
  return !sameMembers || formName.value !== editingFolder.value.name;
});

function selectFolder(id: string) {
  creating.value = false;
  mobileEditing.value = true;
  selectedFolderId.value = id;
  const f = folders.value.find((x) => x.id === id);
  if (f) {
    formName.value = f.name;
    formAccountIds.value = new Set(f.members.map((m) => m.id));
  }
}

function startCreate() {
  creating.value = true;
  mobileEditing.value = true;
  selectedFolderId.value = null;
  formName.value = '';
  formAccountIds.value = new Set();
}

function toggleAccount(id: string) {
  if (formAccountIds.value.has(id)) formAccountIds.value.delete(id);
  else formAccountIds.value.add(id);
  formAccountIds.value = new Set(formAccountIds.value);
}

async function onSave() {
  if (!canSave.value) return;
  saving.value = true;
  try {
    if (creating.value) {
      await props.filters.createFolder({
        name: formName.value.trim(),
        accountIds: [...formAccountIds.value],
      });
      creating.value = false;
    } else if (editingFolder.value) {
      const f = editingFolder.value;
      if (formName.value.trim() !== f.name) {
        await props.filters.updateFolder(f.id, { name: formName.value.trim() });
      }
      const existingIds = new Set(f.members.map((m) => m.id));
      const newIds = formAccountIds.value;
      const sameMembers =
        existingIds.size === newIds.size &&
        [...newIds].every((id) => existingIds.has(id));
      if (!sameMembers) {
        await props.filters.setFolderMembers(f.id, [...newIds]);
      }
    }
  } catch (err) {
    console.error('[FolderManagePopup] save failed', err);
    alert('Lưu thất bại. Vui lòng thử lại.');
  } finally {
    saving.value = false;
  }
}

async function onDeleteFolder() {
  if (!editingFolder.value) return;
  if (!window.confirm(`Xoá thư mục "${editingFolder.value.name}"? Hành động này không thể hoàn tác.`)) return;
  saving.value = true;
  try {
    await props.filters.deleteFolder(editingFolder.value.id);
    selectedFolderId.value = null;
    mobileEditing.value = false;
    formName.value = '';
    formAccountIds.value = new Set();
  } catch (err) {
    console.error('[FolderManagePopup] delete failed', err);
    alert('Xoá thất bại. Vui lòng thử lại.');
  } finally {
    saving.value = false;
  }
}

function onClose() {
  emit('update:modelValue', false);
}

// ─── Helpers ──────────────────────────────────────────
function initials(name: string | null): string {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0][0]?.toUpperCase() || '?';
  return (parts[0][0] + (parts[parts.length - 1][0] || '')).toUpperCase();
}

// Tên ngắn của owner cho chip góc card (vd "Phạm Chí Thành" → "Thành").
function lastWord(name: string | null | undefined): string {
  if (!name) return '';
  const parts = name.trim().split(/\s+/);
  return parts[parts.length - 1] || '';
}

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #6366F1, #8B5CF6)',
  'linear-gradient(135deg, #EF4444, #F59E0B)',
  'linear-gradient(135deg, #10B981, #14B8A6)',
  'linear-gradient(135deg, #F472B6, #EC4899)',
  'linear-gradient(135deg, #3B82F6, #0EA5E9)',
  'linear-gradient(135deg, #A78BFA, #7C3AED)',
  'linear-gradient(135deg, #FB923C, #F97316)',
  'linear-gradient(135deg, #06B6D4, #0891B2)',
];
function hashIdx(s: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h) % mod;
}
function accountGradient(id: string): string {
  return AVATAR_GRADIENTS[hashIdx(id, AVATAR_GRADIENTS.length)];
}
function memberAvatarStyle(member: AccountFolder['members'][number], idx: number) {
  if (member.avatarUrl) {
    return { backgroundImage: `url(${member.avatarUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' };
  }
  return { background: AVATAR_GRADIENTS[(hashIdx(member.id, AVATAR_GRADIENTS.length) + idx) % AVATAR_GRADIENTS.length] };
}

// ─── Lifecycle ────────────────────────────────────────
watch(() => props.modelValue, async (open) => {
  if (open) {
    loadingAccounts.value = true;
    try {
      await Promise.all([fetchAccounts(), props.filters.fetchFolders()]);
    } finally {
      loadingAccounts.value = false;
    }
    // Sync view state from current filter
    viewFolderId.value = props.filters.state.folderId;
    viewAccountId.value = props.currentAccountId ?? null;
    viewNickSearch.value = '';

    // Default to view tab
    activeTab.value = 'view';

    // Pre-select folder in manage tab if any (keep mobile list view open initially)
    mobileEditing.value = false;
    const currentId = props.filters.state.folderId;
    if (currentId) {
      selectFolder(currentId);
    } else {
      selectedFolderId.value = null;
      creating.value = false;
    }
  }
});

onMounted(() => {
  if (props.modelValue) fetchAccounts();
});
</script>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.48);
  backdrop-filter: blur(2px);
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  font-family: var(--font, 'Plus Jakarta Sans Variable', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
}

.modal {
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 14px;
  box-shadow: var(--sh-pop, 0 24px 56px rgba(15, 23, 42, 0.16));
  width: 100%;
  max-width: 880px;
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: var(--ink, #141a24);
  font-size: 13px;
  -webkit-font-smoothing: antialiased;
}

.modal-header {
  padding: 8px 16px 0;
  border-bottom: 1px solid var(--line, #e7eaf0);
  display: flex;
  align-items: flex-end;
  gap: 8px;
  background: var(--surface-2, #f7f9fc);
  flex-shrink: 0;
}

/* Tabs */
.tabs {
  display: flex;
  gap: 4px;
  flex: 1;
}
.tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px 10px;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  font-size: 13px;
  font-weight: 550;
  color: var(--ink-3, #6b7488);
  cursor: pointer;
  font-family: inherit;
  margin-bottom: -1px;
  white-space: nowrap;
}
.tab:hover { color: var(--ink, #141a24); }
.tab.active {
  color: var(--brand-700, #0b5880);
  border-bottom-color: var(--brand, #1786be);
  font-weight: 650;
}

.modal-close {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--ink-3, #6b7488);
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 6px;
  flex-shrink: 0;
}
.modal-close:hover { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }

.modal-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* ═════════ TAB 1: VIEW BODY ═════════ */
.view-body {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 18px 22px;
  overflow-y: auto;
}
.view-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.view-section-label {
  font-size: 11px;
  font-weight: 700;
  color: var(--ink-3, #6b7488);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  display: flex;
  align-items: center;
  gap: 6px;
}

.folder-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  max-height: 228px;
  overflow-y: auto;
  padding: 2px 2px 6px;
}
.folder-card {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: flex-start;
  gap: 11px;
  padding: 10px 12px;
  background: var(--surface, #ffffff);
  border: 1.5px solid var(--line, #e7eaf0);
  border-radius: 10px;
  cursor: pointer;
  transition: border-color 0.14s, background-color 0.14s, transform 0.12s;
  font-family: inherit;
  text-align: left;
  height: 66px;
  min-width: 0;
}
.fc-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.folder-card:hover {
  border-color: var(--ink-4, #97a0b3);
  transform: translateY(-1px);
  box-shadow: var(--sh-sm, 0 2px 8px rgba(15, 23, 42, 0.05));
}
.folder-card.selected {
  border-color: var(--brand, #1786be);
  background: var(--brand-soft, #e4f1f8);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--brand, #1786be) 22%, transparent);
}

.fc-thumb {
  width: 40px;
  height: 40px;
  position: relative;
  flex-shrink: 0;
}
.fc-thumb .av,
.fc-thumb .single {
  border: 2px solid var(--surface, #ffffff);
  border-radius: 50%;
  color: white;
  font-size: 10px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  background-size: cover;
  background-position: center;
  overflow: hidden;
}
.fc-thumb .av { position: absolute; width: 25px; height: 25px; }
.fc-thumb .av-0 { top: 0; left: 0; }
.fc-thumb .av-1 { bottom: 0; right: 0; }
.fc-thumb .single { width: 40px; height: 40px; font-size: 14px; border: none; }
.fc-thumb .single.empty { background: var(--surface-3, #f1f4f9); color: var(--ink-4, #97a0b3); }
.fc-thumb-all {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: linear-gradient(135deg, var(--brand-600, #0f6fa0), var(--brand, #1786be));
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.fc-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #141a24);
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.folder-card.selected .fc-name { color: var(--brand-700, #0b5880); }
.fc-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--ink-3, #6b7488);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
.nk-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
.nk-dot.on { background: var(--success, #12b76a); }
.nk-dot.off { background: var(--ink-4, #97a0b3); }
.nk-sep { color: var(--ink-4, #97a0b3); font-weight: 700; }

/* Nick search */
.nick-search {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--surface-2, #f7f9fc);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 8px;
}
.nick-search:focus-within {
  background: var(--surface, #ffffff);
  border-color: var(--brand, #1786be);
  box-shadow: 0 0 0 3px var(--brand-soft, #e4f1f8);
}
.nick-search .ic { color: var(--ink-4, #97a0b3); display: inline-flex; }
.nick-search input {
  flex: 1;
  border: none;
  outline: none;
  background: transparent;
  font-size: 13px;
  font-family: inherit;
  color: var(--ink, #141a24);
  min-width: 0;
}
.ns-clear {
  background: transparent;
  border: none;
  color: var(--ink-3, #6b7488);
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 4px;
  display: inline-flex;
}
.ns-clear:hover { color: var(--error, #f04438); background: var(--error-soft, #fdeceb); }

/* Nick pickbox */
.nick-pickbox {
  background: var(--surface-2, #f7f9fc);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 10px;
  padding: 6px;
  height: 250px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.nick-pick-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  background: var(--surface, #ffffff);
  border: 1px solid transparent;
  border-radius: 8px;
  cursor: pointer;
  font-family: inherit;
  text-align: left;
  width: 100%;
  transition: border-color 0.12s, background-color 0.12s;
}
.nick-pick-row:hover { border-color: var(--line, #e7eaf0); background: var(--surface-3, #f1f4f9); }
.nick-pick-row.selected {
  background: var(--brand-soft, #e4f1f8);
  border-color: color-mix(in srgb, var(--brand, #1786be) 45%, transparent);
}
.nick-pick-rowwrap { display: flex; align-items: center; gap: 4px; }
.nick-pick-rowwrap > .nick-pick-row { flex: 1; min-width: 0; }
.np-actions { display: flex; gap: 2px; flex-shrink: 0; }
.np-act {
  background: transparent; border: 1px solid transparent; border-radius: 6px;
  width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; padding: 0; color: var(--ink-3, #6b7488);
}
.np-act:hover:not(:disabled) {
  background: var(--surface-3, #f1f4f9);
  border-color: var(--line, #e7eaf0);
  color: var(--ink, #141a24);
}
.np-act:disabled { opacity: 0.32; cursor: not-allowed; }
.np-act svg { width: 14px; height: 14px; }

.np-avatar-img,
.np-avatar {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
  object-fit: cover;
}
.np-body { flex: 1; min-width: 0; }
.np-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #141a24);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nick-pick-row.selected .np-name { color: var(--brand-700, #0b5880); }
.np-sub {
  font-size: 11px;
  color: var(--ink-3, #6b7488);
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 1px;
}
.np-sub .status-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--success, #12b76a); display: inline-block; }
.np-sub .status-dot.off { background: var(--ink-4, #97a0b3); }
.np-check {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--brand, #1786be);
  color: white;
  font-size: 12px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}
.nick-empty {
  padding: 24px;
  text-align: center;
  font-size: 12px;
  color: var(--ink-3, #6b7488);
  font-style: italic;
}

/* ═════════ TAB 2: MANAGE BODY ═════════ */
.manage-body {
  display: grid;
  grid-template-columns: 260px 1fr;
}

.ml-list {
  border-right: 1px solid var(--line, #e7eaf0);
  background: var(--surface-2, #f7f9fc);
  padding: 14px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}
.ml-list-label {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--ink-3, #6b7488);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  margin-bottom: 10px;
  padding-left: 8px;
}

.ml-folder-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border-radius: 8px;
  cursor: pointer;
  margin-bottom: 3px;
  border: 1px solid transparent;
  background: transparent;
  font-family: inherit;
  text-align: left;
  width: 100%;
  transition: background-color 0.12s, border-color 0.12s;
}
.ml-folder-item:hover { background: var(--surface, #ffffff); border-color: var(--line, #e7eaf0); }
.ml-folder-item.selected {
  background: var(--surface, #ffffff);
  border-color: var(--brand, #1786be);
  box-shadow: var(--sh-xs, 0 1px 2px rgba(20, 26, 36, 0.06));
}

.ml-thumb { width: 32px; height: 32px; position: relative; flex-shrink: 0; }
.ml-thumb .av,
.ml-thumb .single {
  border: 2px solid var(--surface, #ffffff);
  border-radius: 50%;
  color: white;
  font-size: 9px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  background-size: cover;
  background-position: center;
}
.ml-thumb .av { position: absolute; width: 20px; height: 20px; }
.ml-thumb .av-0 { top: 0; left: 0; }
.ml-thumb .av-1 { bottom: 0; right: 0; }
.ml-thumb .single { width: 32px; height: 32px; font-size: 12px; border: none; }
.ml-thumb .single.empty { background: var(--surface-3, #f1f4f9); color: var(--ink-4, #97a0b3); }

.ml-body { flex: 1; min-width: 0; }
.ml-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #141a24);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ml-folder-item.selected .ml-name { color: var(--brand-700, #0b5880); }
.ml-sub { font-size: 11px; color: var(--ink-3, #6b7488); }
.ml-count {
  font-size: 11px;
  font-weight: 600;
  color: var(--ink-3, #6b7488);
  background: var(--surface-3, #f1f4f9);
  padding: 2px 7px;
  border-radius: 999px;
  flex-shrink: 0;
}
.ml-folder-item.selected .ml-count { background: var(--brand, #1786be); color: white; }

.ml-create-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 12px;
  margin-top: 8px;
  background: var(--surface, #ffffff);
  border: 1px dashed var(--ink-4, #97a0b3);
  border-radius: 8px;
  color: var(--brand-700, #0b5880);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
  justify-content: center;
}
.ml-create-btn:hover { border-color: var(--brand, #1786be); background: var(--brand-soft, #e4f1f8); }

.ml-sync-btn {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 9px 12px;
  margin-top: 6px;
  background: var(--brand, #1786be);
  border: none;
  border-radius: 8px;
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
  justify-content: center;
  transition: background-color 0.14s;
}
.ml-sync-btn:hover:not(:disabled) { background: var(--brand-600, #0f6fa0); }
.ml-sync-btn:disabled { opacity: 0.7; cursor: default; }
.ml-sync-spin { display: inline-block; animation: ml-spin 0.8s linear infinite; }
@keyframes ml-spin { to { transform: rotate(360deg); } }
.ml-sync-msg {
  margin-top: 7px;
  font-size: 11.5px;
  color: var(--success, #12b76a);
  background: var(--success-soft, #e7f7ef);
  border: 1px solid color-mix(in srgb, var(--success, #12b76a) 35%, transparent);
  border-radius: 7px;
  padding: 6px 9px;
  line-height: 1.4;
}

.ml-mobile-back {
  display: none;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface-2, #f7f9fc);
  color: var(--brand-700, #0b5880);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.ml-nick-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ml-owner-select {
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12.5px;
  color: var(--ink, #141a24);
  background: var(--surface, #ffffff);
  font-family: inherit;
  max-width: 170px;
}

.ml-edit {
  padding: 18px 22px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 380px;
}

.ml-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--ink-3, #6b7488);
  text-align: center;
  padding: 20px;
}
.ml-empty-icon { margin-bottom: 10px; opacity: 0.55; color: var(--ink-3, #6b7488); }
.ml-empty-title { font-size: 14px; font-weight: 600; color: var(--ink-2, #475066); }
.ml-empty-sub { font-size: 12px; margin-top: 4px; color: var(--ink-3, #6b7488); }

.ml-edit-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--line, #e7eaf0);
}
.ml-name-input { display: flex; flex-direction: column; gap: 6px; flex: 1; min-width: 0; }
.ml-name-input label {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--ink-3, #6b7488);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.ml-name-input input {
  font-family: inherit;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink, #141a24);
  padding: 8px 12px;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 8px;
  outline: none;
  max-width: 360px;
  width: 100%;
  background: var(--surface, #ffffff);
}
.ml-name-input input:focus {
  border-color: var(--brand, #1786be);
  box-shadow: 0 0 0 3px var(--brand-soft, #e4f1f8);
}
.ml-delete-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 7px 12px;
  font-size: 12px;
  font-weight: 600;
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 8px;
  color: var(--error, #f04438);
  cursor: pointer;
  font-family: inherit;
  flex-shrink: 0;
}
.ml-delete-btn:hover { background: var(--error-soft, #fdeceb); border-color: var(--error, #f04438); }

.ml-nick-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.ml-nick-section-head .title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #141a24);
  display: flex;
  align-items: center;
  gap: 8px;
}
.ml-nick-section-head .title .selected-count {
  background: var(--brand, #1786be);
  color: white;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 700;
  border-radius: 999px;
}
.ml-nick-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: var(--surface-2, #f7f9fc);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 8px;
  width: 220px;
}
.ml-nick-search .ic { color: var(--ink-4, #97a0b3); display: inline-flex; }
.ml-nick-search input {
  flex: 1;
  border: none;
  outline: none;
  background: transparent;
  font-size: 12.5px;
  font-family: inherit;
  color: var(--ink, #141a24);
  min-width: 0;
}

.ml-loading {
  padding: 40px 20px;
  text-align: center;
  color: var(--ink-3, #6b7488);
  font-size: 13px;
  font-style: italic;
}

.nick-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
}

.nick-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  background: var(--surface, #ffffff);
  border: 1.5px solid var(--line, #e7eaf0);
  border-radius: 12px;
  cursor: pointer;
  position: relative;
  transition: box-shadow 0.12s, transform 0.12s, background-color 0.12s;
  text-align: left;
  font-family: inherit;
  min-width: 0;
}
.nick-card:hover {
  transform: translateY(-1px);
  box-shadow: var(--sh-sm, 0 3px 10px rgba(15, 23, 42, 0.08));
}
.nick-card.is-online  { border-color: var(--success, #12b76a); }
.nick-card.is-pending { border-color: var(--warning, #f5a524); }
.nick-card.is-offline { border-color: var(--error, #f04438); }
.nick-card.selected {
  background: var(--brand-softer, #f2f8fc);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--brand, #1786be) 25%, transparent);
}

.nick-card .nick-check {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 20px;
  height: 20px;
  border: 1.5px solid var(--ink-4, #cbd5e1);
  border-radius: 6px;
  background: var(--surface, #ffffff);
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-size: 12px;
  font-weight: 700;
}
.nick-card.selected .nick-check { background: var(--brand, #1786be); border-color: var(--brand, #1786be); }

.nick-card .nick-head { display: flex; align-items: center; gap: 9px; min-width: 0; }
.nick-card .nick-avatar,
.nick-card .nick-avatar-img {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-size: 13px;
  font-weight: 700;
  object-fit: cover;
}
.nick-card .nick-id { min-width: 0; padding-right: 18px; }
.nick-card .nick-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #141a24);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nick-card .nick-phone {
  font-size: 11.5px;
  color: var(--ink-3, #6b7488);
  font-variant-numeric: tabular-nums;
}
.nick-card .nick-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.nick-card .nick-status {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px;
}
.nick-card .nick-status .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.nick-card .nick-status.is-online  { background: var(--success-soft, #e7f7ef); color: var(--success, #12b76a); }
.nick-card .nick-status.is-pending { background: var(--warning-soft, #fdf3e2); color: var(--warning, #f5a524); }
.nick-card .nick-status.is-offline { background: var(--error-soft, #fdeceb); color: var(--error, #f04438); }
.nick-card .nick-owner { font-size: 10.5px; color: var(--ink-3, #94a3b8); white-space: nowrap; }

/* ═════════ FOOTER ═════════ */
.modal-footer {
  padding: 12px 22px;
  border-top: 1px solid var(--line, #e7eaf0);
  background: var(--surface-2, #f7f9fc);
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-shrink: 0;
  gap: 12px;
}
.mf-status { font-size: 12.5px; color: var(--ink-3, #6b7488); min-width: 0; }
.mf-status strong { color: var(--brand-700, #0b5880); font-weight: 700; }
.mf-status .muted { font-style: italic; opacity: 0.75; }
.mf-actions { display: flex; gap: 8px; flex-shrink: 0; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 16px;
  font-size: 13px;
  font-weight: 600;
  border-radius: 8px;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  cursor: pointer;
  font-family: inherit;
  white-space: nowrap;
}
.btn:hover { background: var(--surface-3, #f1f4f9); }
.btn.primary {
  background: var(--brand, #1786be);
  border-color: var(--brand, #1786be);
  color: white;
}
.btn.primary:hover:not(:disabled) { background: var(--brand-600, #0f6fa0); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }

/* ═════════ RESPONSIVE (Tablet & Mobile Bottom Sheet) ═════════ */
@media (max-width: 860px) {
  .folder-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .nick-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 767px) {
  .modal-backdrop {
    padding: 0;
    align-items: flex-end;
  }
  .modal {
    max-width: 100%;
    max-height: 92dvh;
    border-radius: 16px 16px 0 0;
    border-bottom: 0;
  }
  .modal-header { padding: 8px 12px 0; }
  .view-body { padding: 14px 14px calc(16px + env(safe-area-inset-bottom, 0px)); gap: 14px; }
  .folder-grid { grid-template-columns: 1fr; max-height: 200px; }
  .nick-pickbox { height: 220px; }
  .manage-body {
    grid-template-columns: 1fr;
  }
  .manage-body .ml-list {
    border-right: 0;
    padding: 12px;
  }
  .manage-body .ml-edit {
    display: none;
    padding: 12px;
    min-height: 280px;
  }
  .manage-body.mobile-editing .ml-list {
    display: none;
  }
  .manage-body.mobile-editing .ml-edit {
    display: flex;
  }
  .ml-mobile-back {
    display: inline-flex;
  }
  .ml-nick-search { width: 100%; }
  .ml-owner-select { max-width: none; flex: 1; }
  .nick-grid { grid-template-columns: 1fr; }
  .modal-footer {
    flex-direction: column;
    align-items: stretch;
    padding: 10px 14px calc(12px + env(safe-area-inset-bottom, 0px));
    gap: 8px;
  }
  .mf-actions { display: grid; grid-template-columns: 1fr 1fr; }
}
</style>
