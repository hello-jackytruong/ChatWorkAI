<template>
  <div class="cfb">
    <!-- ① Chatwoot-style underline tabs (Cá nhân | Nhóm | Chính | Ưu tiên) -->
    <div class="cfb-tabs" role="tablist" aria-label="Phân loại hộp thư">
      <button
        v-for="tab in TABS"
        :key="tab.key"
        type="button"
        role="tab"
        :aria-selected="filters.state.activeTab === tab.key"
        class="cfb-tab"
        :class="{
          active: filters.state.activeTab === tab.key,
          'has-unread': tab.key === 'other' && priorityHasUnread,
        }"
        @click="setActiveTab(tab.key)"
        :title="tab.tooltip"
      >
        <span class="tab-label">{{ tab.label }}</span>
      </button>
    </div>

    <!-- ② Single-line compact status pills — zero height bloat, no jarring collapse/expand -->
    <div id="inbox-quick-filters" class="cfb-pills-row" aria-label="Bộ lọc nhanh trạng thái">
      <button
        type="button"
        class="pill alert"
        :class="{ active: filters.state.quickPills.has('unread') }"
        :aria-pressed="filters.state.quickPills.has('unread')"
        @click="filters.toggleQuickPill('unread')"
      >
        <span class="pill-label">Chưa đọc</span>
        <span class="count">{{ counts.unread ?? 0 }}</span>
      </button>
      <button
        type="button"
        class="pill warning"
        :class="{ active: filters.state.quickPills.has('unanswered') }"
        :aria-pressed="filters.state.quickPills.has('unanswered')"
        @click="filters.toggleQuickPill('unanswered')"
      >
        <span class="pill-label">Chưa rep</span>
        <span class="count">{{ counts.unanswered ?? 0 }}</span>
      </button>
      <button
        type="button"
        class="pill danger"
        :class="{ active: filters.state.quickPills.has('stuck') }"
        :aria-pressed="filters.state.quickPills.has('stuck')"
        @click="filters.toggleQuickPill('stuck')"
      >
        <span class="pill-label">Đình trệ</span>
        <span class="count">{{ counts.stuck ?? 0 }}</span>
      </button>
      <button
        type="button"
        class="pill success"
        :class="{ active: filters.state.quickPills.has('ready') }"
        :aria-pressed="filters.state.quickPills.has('ready')"
        @click="filters.toggleQuickPill('ready')"
      >
        <span class="pill-label">Sẵn sàng</span>
        <span class="count">{{ counts.ready ?? 0 }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
const props = defineProps<{
  filters: any;
  totalCount?: number;
  counts: {
    unread?: number;
    unanswered?: number;
    stuck?: number;
    ready?: number;
    individual?: number;
    group?: number;
    main?: number;
    other?: number;
  };
  /** 2026-06-11 — tab Ưu tiên KHÔNG hiện số đếm, nhưng IN ĐẬM hơn khi có hội thoại
   *  chưa đọc trong tab này. Đọc hết → hết đậm. ChatView truyền cờ này xuống. */
  priorityHasUnread?: boolean;
}>();

// 2026-06-20: phát khi click LẠI tab đang active → ChatView clear ô tìm kiếm.
const emit = defineEmits<{ 'reselect-tab': [] }>();

type TabKey = 'personal' | 'group' | 'main' | 'other';

const TABS: Array<{
  key: TabKey;
  label: string;
  tooltip: string;
}> = [
  { key: 'personal', label: 'Cá nhân', tooltip: 'Chỉ hội thoại 1-1 (user với user)' },
  { key: 'group',    label: 'Nhóm',    tooltip: 'Chỉ hội thoại nhóm' },
  { key: 'main',     label: 'Chính',   tooltip: 'Hộp thư chính (cả user lẫn nhóm)' },
  { key: 'other',    label: 'Ưu tiên', tooltip: 'Hội thoại ưu tiên (đã ghim từ menu chuột phải)' },
];

function setActiveTab(key: TabKey) {
  const sameTab = props.filters.state.activeTab === key;
  props.filters.state.activeTab = key;
  if (sameTab) emit('reselect-tab');
}
</script>

<style scoped>
.cfb {
  background: var(--pilot-surface, var(--surface, #ffffff));
  flex-shrink: 0;
}

/* ① Chatwoot-style underline tabs */
.cfb-tabs {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  padding: 0 10px;
  border-bottom: 1px solid var(--pilot-border, var(--line, #e7eaf0));
  gap: 2px;
}
.cfb-tab {
  position: relative;
  height: 34px;
  padding: 0 4px;
  text-align: center;
  font-size: 12px;
  font-weight: 600;
  color: var(--pilot-muted, var(--ink-3, #6b7488));
  cursor: pointer;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  background: transparent;
  transition: color 0.14s ease, border-color 0.14s ease;
  display: flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  overflow: hidden;
  font-family: inherit;
}
.cfb-tab:hover {
  color: var(--pilot-ink, var(--ink, #141a24));
}
.cfb-tab.active {
  color: var(--pilot-accent, var(--brand, #1786be));
  border-bottom-color: var(--pilot-accent, var(--brand, #1786be));
}
.cfb-tab.has-unread:not(.active) {
  color: var(--pilot-ink, var(--ink, #141a24));
  font-weight: 750;
}
.cfb-tab.has-unread .tab-label::after {
  content: '';
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 4px;
  border-radius: 50%;
  background: #f04438;
  vertical-align: middle;
}
.cfb-tab .tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ② Compact single-line quick status pills */
.cfb-pills-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--pilot-border, var(--line, #e7eaf0));
  background: var(--pilot-surface-muted, var(--surface-2, #f7f9fc));
  overflow-x: auto;
  scrollbar-width: none;
}
.cfb-pills-row::-webkit-scrollbar { display: none; }

.pill {
  flex: 1 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 550;
  cursor: pointer;
  border: 1px solid var(--pilot-border, var(--line, #e7eaf0));
  background: var(--pilot-surface, var(--surface, #ffffff));
  color: var(--pilot-ink-2, var(--ink-2, #475066));
  font-family: inherit;
  line-height: 1;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.pill:hover {
  border-color: #cbd5e1;
  color: var(--pilot-ink, var(--ink, #141a24));
}
.pill .count {
  font-size: 10.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--pilot-muted, var(--ink-3, #6b7488));
}

.pill.alert.active {
  background: #fdeceb;
  border-color: #f6b9b4;
  color: #b42318;
  font-weight: 650;
}
.pill.alert.active .count { color: #b42318; }

.pill.warning.active {
  background: #fdf3e2;
  border-color: #f4cf8f;
  color: #b45309;
  font-weight: 650;
}
.pill.warning.active .count { color: #b45309; }

.pill.danger.active {
  background: #fef2f2;
  border-color: #fca5a5;
  color: #b91c1c;
  font-weight: 650;
}
.pill.danger.active .count { color: #b91c1c; }

.pill.success.active {
  background: #e7f7ef;
  border-color: #a9dcba;
  color: #157f3c;
  font-weight: 650;
}
.pill.success.active .count { color: #157f3c; }
:global([data-theme="dark"]) .pill.warning.active,
:global([data-theme="dark"]) .pill.warning.active .count { background: rgba(245, 165, 36, 0.18); color: #fcd34d; border-color: rgba(251, 191, 36, 0.4); }
:global([data-theme="dark"]) .pill.danger.active,
:global([data-theme="dark"]) .pill.danger.active .count,
:global([data-theme="dark"]) .pill.alert.active,
:global([data-theme="dark"]) .pill.alert.active .count { background: rgba(248, 113, 113, 0.18); color: #fca5a5; border-color: rgba(248, 113, 113, 0.4); }
:global([data-theme="dark"]) .pill.success.active,
:global([data-theme="dark"]) .pill.success.active .count { background: rgba(34, 197, 94, 0.16); color: #86efac; border-color: rgba(74, 222, 128, 0.4); }

@media (max-width: 767px) {
  .pill {
    padding: 0 5px;
    font-size: 10.5px;
    gap: 3px;
  }
  .pill .count {
    font-size: 10px;
  }
}
</style>
