<template>
  <div
    class="smax-chat-grid"
    :class="{
      'scope-open': scopeOpen,
      'info-open': showContactPanel && !!selectedConv?.contact,
      'has-thread': !!selectedConvId,
    }"
    @keydown.esc="onEscapeKey"
  >
    <MobileChatView
      v-if="isMobile && selectedConvId"
      @back="router.push({ name: 'Chat', params: { convId: '' } })"
    />

    <!-- Backdrop when Filter Popover (desktop) or Filter Bottom Sheet (mobile) is open -->
    <div
      v-if="scopeOpen"
      class="scope-backdrop"
      aria-hidden="true"
      @click="closeScope"
    />

    <!-- Focused Filter Panel: Floating Popover on Desktop / Bottom Sheet on Mobile -->
    <ConversationFilterSidebar
      v-show="scopeOpen"
      id="chat-scope"
      ref="scopeSidebar"
      aria-label="Phạm vi và bộ lọc hội thoại"
      :filters="inboxFilters"
      :workspace-name="workspaceName"
      :current-user-name="currentUserName"
      :current-user-id="currentUserId"
      :all-accounts-count="zaloAccounts?.length || 0"
      :account-statuses="accountStatuses"
      :total-unread="totalUnreadCount"
      :result-count="conversations.length"
      :current-account-id="accountFilter"
      :current-account="currentAccount"
      @close="closeScope"
      @manage-folders="showFolderManagePopup = true"
      @clear-account-filter="onFilterAccount(null)"
    />

    <!-- COL 1: conversation list — unified Chatwoot-style compact header + underline tabs -->
    <section v-show="!isMobile || !selectedConvId" class="smax-conv-col" aria-label="Danh sách hội thoại">
      <!-- FIX socket-chết v2 — báo mất kết nối realtime, KHÔNG để chết âm thầm (bỏ lỡ khách). -->
      <div v-if="realtimeOffline" class="realtime-offline-banner" role="status">
        <span class="dot" />
        Mất kết nối realtime — đang thử kết nối lại...
      </div>
      <!-- work-scope 2026-06-15 — 1 DÒNG tóm tắt "N tin ở M nick khác" -->
      <button
        v-if="outOfScopeTotal > 0"
        class="out-of-scope-bar"
        :title="`Có ${outOfScopeTotal} tin ở ${outOfScopeNickCount} nick khác — bấm để xem tất cả`"
        @click="onShowAllOutOfScope"
      >
        <v-icon size="16" class="oos-icon">mdi-bell-outline</v-icon>
        <span class="oos-text">{{ outOfScopeTotal }} tin ở {{ outOfScopeNickCount }} nick khác</span>
      </button>
      <ConversationList
        ref="listRef"
        :conversations="conversations"
        :selected-id="selectedConvId"
        :loading="loadingConvs"
        :accounts="accountList"
        :selected-account-ids="selectedAccountIds"
        :active-tab-key="inboxFilters.state.activeTab"
        :auto-compose-phone="autoComposePhone"
        :following-pairs="followingPairs"
        :sort-mode="inboxFilters.state.sortMode"
        :scope-open="scopeOpen"
        :active-filter-count="inboxFilters.activeFilterChips.value.length"
        :active-filter-chips="inboxFilters.activeFilterChips.value"
        :scope-label="scopeLabel"
        :is-scoped="isScoped"
        v-model:search="searchQuery"
        @select="onSelectConv"
        @filter-account="onFilterAccount"
        @update:filters="onFiltersUpdate"
        @conversation-moved="onConversationMoved"
        @conversation-deleted="onConversationDeleted"
        @compose-opened="onComposeOpened"
        @follow-changed="onFollowChanged"
        @toggle-scope="toggleScope"
        @toggle-sort="toggleSortMode"
        @manage-folders="showFolderManagePopup = true"
        @clear-filters="inboxFilters.clearAll"
      >
        <template #filters>
          <ConversationFilterBar
            :filters="inboxFilters"
            :total-count="conversations.length"
            :counts="conversationCounts"
            :priority-has-unread="priorityHasUnread"
            @reselect-tab="onReselectActiveTab"
          />
        </template>
      </ConversationList>
    </section>

    <!-- COL 3: message thread (giữ nguyên — handles header/messages/input bên trong) -->
    <MessageThread
      v-if="!isMobile || selectedConvId"
      :conversation="selectedConv"
      :messages="visibleMessages"
      :loading="loadingMsgs"
      :sending="sendingMsg"
      :ai-suggestion="aiSuggestion"
      :ai-suggestion-loading="aiSuggestionLoading"
      :ai-suggestion-error="aiSuggestionError"
      :all-conversations="conversations"
      :replying-to="replyingTo"
      :editing-message="editingMessage"
      :typing-users="currentTypers"
      :show-contact-panel="showContactPanel"
      class="smax-msg-col"
      @send="handleSend"
      @ask-ai="generateAiSuggestion"
      @composer-edited="invalidateAiSuggestion"
      @open-media-tab="onOpenMediaTab"
      @toggle-contact-panel="showContactPanel = !showContactPanel"
      @add-reaction="onAddReaction"
      @remove-reaction="onRemoveReaction"
      @delete-message="onDeleteMessage"
      @undo-message="onUndoMessage"
      @edit-message="onEditMessage"
      @forward-message="onForwardMessage"
      @set-reply-to="setReplyTo"
      @set-editing="setEditing"
      @cancel-reply-edit="onCancelReplyEdit"
      @typing="onTyping"
      @refresh-thread="selectedConvId && fetchMessages(selectedConvId)"
      @switch-conversation="onSwitchToNickConv"
      @profile-synced="patchContactProfile"
    />

    <!-- Folder management modal (overlay) -->
    <FolderManagePopup
      v-model="showFolderManagePopup"
      :filters="inboxFilters"
      :all-accounts-count="zaloAccounts?.length || 0"
      :account-statuses="accountStatuses"
      :total-unread="totalUnreadCount"
      :current-account-id="accountFilter"
      @view-applied="onFolderViewApplied"
    />

    <!-- COL 4: contact info panel (chỉ hiện khi có contact) -->
    <ChatContactPanel
      v-if="showContactPanel && selectedConv?.contact"
      ref="contactPanelRef"
      :contact-id="selectedConv.contact.id"
      :contact="selectedConv.contact"
      :friendship="selectedConv.friendship ?? null"
      :active-zalo-account-id="selectedConv.zaloAccount?.id ?? null"
      :friend-id="selectedConv.friendship?.id ?? null"
      :conversation-id="selectedConv.id ?? null"
      :active-zalo-account-name="selectedConv.zaloAccount?.displayName ?? null"
      :ai-summary="aiSummary"
      :ai-summary-loading="aiSummaryLoading"
      :ai-sentiment="aiSentiment"
      :ai-sentiment-loading="aiSentimentLoading"
      class="smax-info-col"
      @refresh-ai-summary="generateAiSummary"
      @refresh-ai-sentiment="generateAiSentiment"
      @close="showContactPanel = false"
      @saved="fetchConversations()"
      @status-changed="onPanelStatusChanged"
    />
  </div>
</template>

<script setup lang="ts">
import { isExtension } from '@ee/edition';
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '@/api/index';
import { useToast } from '@/composables/use-toast';
import ConversationList from '@/components/chat/ConversationList.vue';
import MessageThread from '@/components/chat/MessageThread.vue';
import ChatContactPanel from '@/components/chat/ChatContactPanel.vue';
import ConversationFilterSidebar from '@/components/chat/ConversationFilterSidebar.vue';
import ConversationFilterBar from '@/components/chat/ConversationFilterBar.vue';
import FolderManagePopup from '@/components/chat/FolderManagePopup.vue';
import { useChat } from '@/composables/use-chat';
import { useInboxFilters } from '@/composables/use-inbox-filters';
import { useAuthStore } from '@/stores/auth';
import { usePrivacyStore } from '@/stores/privacy';
import { useChatOperations } from '@/composables/use-chat-operations';
import { useZaloAccounts } from '@/composables/use-zalo-accounts';
import { useWorkScope } from '@/composables/use-work-scope';
import { shouldAdoptNickScope } from '@/composables/work-scope-logic';
import MobileChatView from '@/views/MobileChatView.vue';
import { useOfflineQueue } from '@/composables/use-offline-queue';
import { useMobile } from '@/composables/use-mobile';

const { isMobile } = useMobile();
const route = useRoute();
const router = useRouter();

const {
  conversations, selectedConvId, selectedConv, messages,
  loadingConvs, loadingMsgs, sendingMsg, searchQuery, accountFilter, extraFilters,
  aiSuggestion, aiSuggestionLoading, aiSuggestionError,
  aiSummary, aiSummaryLoading, aiSentiment, aiSentimentLoading,
  fetchConversations, fetchAiConfig, fetchMessages, selectConversation, sendMessage, sendMessageTo,
  generateAiSuggestion, invalidateAiSuggestion, generateAiSummary, generateAiSentiment,
  initSocket, destroySocket, getSocket,
  typingConvIds, realtimeOffline,
  outOfScopeCounts, clearOutOfScopeBadge,
  patchContactProfile,
} = useChat();

const {
  typingUsers, replyingTo, editingMessage,
  addReaction, removeReaction, sendTypingEvent, deleteMessage, undoMessage,
  editMessage, forwardMessage,
  setReplyTo, clearReplyTo, setEditing, clearEditing,
  registerSocketListeners,
} = useChatOperations();

// ════════ Auth (cần để compute isOwnedByMe fallback cho accountList) ════════
const authStore = useAuthStore();

// ════════ Zalo accounts (for FilterRail nick picker) ════════
const { accounts: zaloAccounts, fetchAccounts: fetchZaloAccounts } = useZaloAccounts();
// work-scope (nguồn chân lý mới; accountFilter là facade bắc qua nó). Dùng validateAgainst
// để lọc scope đã lưu chỉ còn nick CÓ QUYỀN — bảo mật, Anh nhấn mạnh 2026-06-15.
const workScope = useWorkScope();
// FIX 2026-06-23 (anh báo: chỉ mở 1 nick mà bộ tag cột 2 vẫn load ALL): selectedAccountIds
// truyền xuống ConversationList để fetch /conversations/sidebar-tags theo PHẠM VI XEM.
// TRƯỚC ĐÂY là ref CHẾT luôn [] (không gán bao giờ) → FE gửi accountIds rỗng → BE trả tag
// của MỌI nick. Nối thẳng vào workScope.accountIds (nguồn chân lý PHẠM VI XEM): mở 1 nick →
// chỉ tag nick đó; rỗng = tất cả nick có quyền (đúng thiết kế). Reactive → đổi nick tự refetch.
const selectedAccountIds = computed(() => workScope.accountIds.value);

// 2026-06-09 (anh chốt) — NHỚ "Phạm vi xem" qua reload/tắt-mở tab. Lưu {folderId, accountId}
// vào localStorage. Khôi phục lúc mount SAU khi fetchZaloAccounts (để validate quyền):
// accountId đã lưu phải còn nằm trong danh sách nick accessible (zaloAccounts đã qua
// getZaloScope ở BE) — nếu không còn quyền/nick bị gỡ thì BỎ, về ALL (tuân thủ scope nghiêm ngặt).
const SCOPE_KEY = 'chat.scope.v1';
function saveScope(folderId: string | null, accountId: string | null) {
  try {
    localStorage.setItem(SCOPE_KEY, JSON.stringify({ folderId, accountId }));
  } catch { /* localStorage đầy/chặn → bỏ qua */ }
}
function loadScopeRaw(): { folderId: string | null; accountId: string | null } {
  try {
    const r = JSON.parse(localStorage.getItem(SCOPE_KEY) || '{}');
    return { folderId: r.folderId ?? null, accountId: r.accountId ?? null };
  } catch { return { folderId: null, accountId: null }; }
}
// Áp scope đã lưu vào state, CÓ validate quyền nick.
// work-scope migration 2026-06-15: NICK giờ do workScope quản (seed từ chat.workscope.v2).
// validateAgainst bỏ nick MẤT QUYỀN (bảo mật — KHÔNG vượt quyền server getZaloScope cấp).
// restoreScope chỉ còn lo FOLDER (chat.scope.v1) — nick đã tách sang workScope.
function restoreScope() {
  const accessibleIds = (zaloAccounts.value || []).map(a => a.id);
  workScope.validateAgainst(accessibleIds); // lọc scope đã lưu chỉ còn nick có quyền
  // Folder: set vào inbox filter (sidebar tự bỏ nếu folder không tồn tại khi render).
  const saved = loadScopeRaw();
  inboxFilters.setFolder(saved.folderId);
}
// work-scope 2026-06-15 — tóm tắt "N tin ở M nick khác" (anh chốt: 1 dòng, không liệt kê).
// CHỈ đếm nick CÓ QUYỀN (join zaloAccounts đã qua getZaloScope) — bảo mật, không lộ/đếm
// nick ngoài quyền.
const outOfScopeAccessible = computed(() => {
  const out: Array<{ id: string; count: number }> = [];
  for (const [id, count] of outOfScopeCounts.value) {
    const acc = (zaloAccounts.value || []).find(a => a.id === id);
    if (!acc) continue; // nick ngoài quyền/đã gỡ → KHÔNG đếm (bảo mật)
    out.push({ id, count });
  }
  return out;
});
const outOfScopeTotal = computed(() => outOfScopeAccessible.value.reduce((s, b) => s + b.count, 0));
const outOfScopeNickCount = computed(() => outOfScopeAccessible.value.length);
// Bấm dòng → về "Toàn bộ" (scope rỗng = tất cả nick có quyền) + reload (anh chốt).
function onShowAllOutOfScope() {
  for (const b of outOfScopeAccessible.value) clearOutOfScopeBadge(b.id);
  workScope.setScope([]); // [] = TẤT CẢ nick có quyền
  window.location.reload();
}

// Theo dõi (anh chốt 2026-06-15) — Set "contactId|nickId" đang theo dõi → ConversationList
// hiện chuông sau tên. Fetch 1 lần lúc mount; cập nhật ngay khi toggle follow ở menu.
const followingPairs = ref<Set<string>>(new Set());
async function fetchFollowingPairs() {
  if (!isExtension) return;
  try {
    const res = await api.get<{ pairs: Array<{ contactId: string; nickId: string; externalThreadId?: string | null }> }>(
      '/automation/care-sessions/listening-pairs',
    );
    // 2026-06-21 dual-key: khớp chuông theo THREAD Zalo (nick+externalThreadId) — chính xác kể cả
    // khi hội thoại trỏ hồ sơ trùng KHÁC với phiên (~29 ca mất chuông). GIỮ khóa contactId làm
    // fallback cho phiên thread-NULL + tương thích. Prefix 'c|'/'t|' để 2 loại khóa không đụng nhau.
    const next = new Set<string>();
    for (const p of res.data.pairs ?? []) {
      // Phiên CÓ thread → CHỈ khóa 't|' (khớp đúng 1 hội thoại theo thread Zalo, KHÔNG lan sang
      // hội thoại khác cùng contact+nick nhưng khác thread). Phiên thread-NULL → khóa 'c|'
      // (wildcard theo contact, giữ hành vi cũ cho phiên không có Friend row). Loại trừ nhau.
      if (p.externalThreadId) next.add(`t|${p.nickId}|${p.externalThreadId}`);
      else next.add(`c|${p.nickId}|${p.contactId}`);
    }
    followingPairs.value = next;
  } catch (err) {
    console.error('[follow] fetch listening-pairs failed', err);
  }
}
function onFollowChanged(_contactId: string, _nickId: string, _following: boolean) {
  // Refetch authoritative: toggle (ConversationList.toggleFollowFromMenu) đã AWAIT API tạo/đóng
  // phiên XONG mới emit → fetch lại ra đúng trạng thái. Tránh lệch khóa c|/t| khi UN-follow
  // (optimistic không biết threadId của phiên nên không xoá được khóa 't|' → chuông treo). 1 GET nhẹ.
  void fetchFollowingPairs();
}

const currentAccount = computed(() => {
  if (!accountFilter.value) return null;
  return zaloAccounts.value.find(a => a.id === accountFilter.value) || null;
});
const accountList = computed(() =>
  (zaloAccounts.value || []).map(a => ({
    id: a.id,
    displayName: a.displayName,
    avatarUrl: a.avatarUrl ?? null,
    ownerUserId: a.ownerUserId,
    privacyMode: (a as any).privacyMode ?? 'sub',
    isOwnedByMe: (a as any).isOwnedByMe ?? (a.ownerUserId === authStore.user?.id),
    owner: (a as any).owner ?? null,
    zaloUid: (a as any).zaloUid ?? null,
  })),
);
// 2026-06-11: trạng thái LIVE từng nick (liveStatus pool → fallback DB status) cho sidebar
// đếm online/offline + chấm màu thay vì chỉ tổng "N nick".
const accountStatuses = computed(() =>
  (zaloAccounts.value || []).map(a => ({
    id: a.id,
    online: (((a as any).liveStatus || a.status) === 'connected'),
  })),
);

// ════════ Phase 6+ Inbox Triage Filters ════════
const inboxFilters = useInboxFilters();
const workspaceName = computed(() => authStore.user?.fullName?.split(' ')[0] || 'CRM');
const currentUserName = computed(() => authStore.user?.fullName || 'Tôi');
const currentUserId = computed(() => authStore.user?.id || '');
const showFolderManagePopup = ref(false);

const totalUnreadCount = computed(() =>
  conversations.value.reduce((sum, c) => sum + ((c as any).unreadCount || 0), 0)
);

// 2026-06-11 — tab "Ưu tiên" (tab=other) KHÔNG hiện số nhưng IN ĐẬM khi còn hội
// thoại chưa đọc. Lấy từ backend (otherUnread) vì khi đang ở tab khác, list cột 2
// không chứa conv tab Ưu tiên. Refresh khi mount / sau move / sau delete.
const priorityUnreadCount = ref(0);
const priorityHasUnread = computed(() => priorityUnreadCount.value > 0);
async function fetchPriorityUnread() {
  try {
    const params: Record<string, string> = {};
    if (accountFilter.value) params.accountId = accountFilter.value;
    const res = await api.get('/conversations/counts', { params });
    priorityUnreadCount.value = res.data?.otherUnread ?? 0;
  } catch {
    /* non-critical badge */
  }
}
// 2026-06-12 (anh báo đơ) — DEBOUNCE: refreshPriorityUnread gọi network /conversations/counts
// (endpoint nặng với admin: 4 count org-wide). Trước đây fire mỗi lần mở conv (route watch +
// click) + mỗi socket → triage nhanh 5-10 conv = 5-10 lần gọi /counts thừa. Gộp burst lại,
// trailing 400ms — badge "Ưu tiên" vẫn cập nhật sau khi ngừng chuyển ~0.4s (chấp nhận được
// cho 1 badge), giảm tải backend đúng phần GROUP 2 cũng lo.
let priorityUnreadTimer: ReturnType<typeof setTimeout> | null = null;
function refreshPriorityUnread() {
  if (priorityUnreadTimer) clearTimeout(priorityUnreadTimer);
  priorityUnreadTimer = setTimeout(() => { void fetchPriorityUnread(); }, 400);
}

// 2026-06-12 (anh báo đơ khi 50 nick gửi tin) — gộp 6 lần .filter() (6 vòng duyệt
// cả list) thành 1 VÒNG LẶP duy nhất. Computed này re-tính mỗi khi conversations.value
// đổi (mỗi tin socket đến của bất kỳ nick nào trong 50 nick) → trước đây 6×100 = 600 phép
// duyệt/lần, giờ còn 100. Badge vẫn cập nhật tức thì trong cùng tick (không debounce →
// không lag con số "Chưa rep" mà sale dựa vào).
const conversationCounts = computed(() => {
  let unread = 0, unanswered = 0, stuck = 0, ready = 0, individual = 0, group = 0;
  for (const c of conversations.value) {
    const cc = c as any;
    if ((cc.unreadCount || 0) > 0) unread++;
    if (cc.isReplied === false) unanswered++;
    if (cc.friendship?.stuckSince != null) stuck++;
    if ((cc.contact?.leadScore || 0) >= 80) ready++;
    if (c.threadType === 'user') individual++;
    else if (c.threadType === 'group') group++;
  }
  return { unread, unanswered, stuck, ready, individual, group };
});

// Apply inbox filter state → extraFilters → refetch.
// Sync ngay extraFilters trên mount để first fetch dùng đúng default tab
// (Cá nhân → threadType=user) thay vì load tất cả conv.
extraFilters.value = inboxFilters.buildQueryParams();

let filterApplyTimer: ReturnType<typeof setTimeout> | null = null;
// M-tier follow-up (2026-05-21) — tách activeTab khỏi debounce.
// Tab click cần FEEDBACK NGAY (cache hit paint instant), 150ms debounce làm user
// cảm giác lag 280-420ms thay vì <100ms. Filter khác (tags/pills) vẫn debounce
// để tránh refetch khi user gõ nhiều ký tự.
watch(
  () => inboxFilters.state.activeTab,
  () => {
    if (filterApplyTimer) clearTimeout(filterApplyTimer);
    // 2026-06-12 — đổi tab (Cá nhân/Nhóm/Chính/Ưu tiên) thì XÓA ô tìm kiếm (anh báo:
    // search dính mãi). Clear trước khi fetch để list tab mới không còn lọc theo từ
    // khóa cũ. Chỉ clear khi đang có search → tránh đổi tab thường bị double-fetch.
    if (searchQuery.value) searchQuery.value = '';
    const params = inboxFilters.buildQueryParams();
    extraFilters.value = params;
    fetchConversations();
    // Bộ lọc link với nhau: số đếm folder cột 1 lọc theo cùng tab (anh chốt).
    void inboxFilters.fetchFolders();
  },
);

// 2026-06-20 (anh báo): click LẠI chính tab đang active (activeTab không đổi → watch trên
// không fire) cũng phải XÓA ô tìm kiếm. ConversationFilterBar emit 'reselect-tab' khi đó.
function onReselectActiveTab() {
  if (searchQuery.value) searchQuery.value = ''; // watch(searchQuery) tự refetch
}
watch(
  () => [
    inboxFilters.state.folderId,
    inboxFilters.state.saleAssigneeId,
    Array.from(inboxFilters.state.quickPills).join(','),
    inboxFilters.state.tagsZalo.join(','),
    inboxFilters.state.tagsCrm.join(','),
    inboxFilters.state.sortMode,
    inboxFilters.state.timeAxis,
    inboxFilters.state.timeRangePreset,
    // 2026-06-08 — Tier-1 deep CRM filter (cột 1 sidebar). Trước đây các field này
    // KHÔNG nằm trong watch → bấm nút sáng nhưng list không refetch ("nút chết").
    inboxFilters.state.autoTags.join(','),
    inboxFilters.state.scoreMin,
    inboxFilters.state.scoreMax,
    inboxFilters.state.scoreTier,
    inboxFilters.state.stages.join(','),
    inboxFilters.state.stuckDuration,
    inboxFilters.state.lastMessageWithin,
    inboxFilters.state.customerWaitingReply,
    inboxFilters.state.saleWaitingReply,
    inboxFilters.state.birthdayWithin7d,
    inboxFilters.state.appointmentWithin24h,
    inboxFilters.state.appointmentOverdue,
    inboxFilters.state.engagementPatterns.join(','),
    inboxFilters.state.messageReplyState,
  ],
  () => {
    if (filterApplyTimer) clearTimeout(filterApplyTimer);
    filterApplyTimer = setTimeout(() => {
      const params = inboxFilters.buildQueryParams();
      extraFilters.value = params;
      fetchConversations();
    }, 150);
  },
  { deep: true }
);

// Anh chốt 2026-05-22: khi privacy state đổi (lock/unlock) → refetch conversation
// list + messages thread đang mở. Server sẽ trả msg.redacted + conv.redacted
// theo state mới → bubble blur cập nhật đúng cả cột 2 + cột 3 ngay lập tức
// (không phải F5 mới apply). Skip lần đầu mount.
const _privacyStore = usePrivacyStore();
watch(
  () => _privacyStore.isUnlocked,
  () => {
    fetchConversations();
    if (selectedConvId.value) fetchMessages(selectedConvId.value);
  },
);

// ════════ Existing handlers ════════
// currentTypers: sale collab typing (typingUsers từ presence) + KH typing
// (typingConvIds từ Wave 1 zalo:typing socket). KH hiện thành "KH" hoặc tên contact.
// Loại bỏ CHÍNH user đang đăng nhập khỏi list — user tự biết mình đang gõ, không
// cần hiện "thanhpc@x đang nhập" cho chính họ thấy. Anh chốt 2026-05-22.
const currentTypers = computed(() => {
  const myId = currentUserId.value;
  const internalAll = (selectedConvId.value ? typingUsers.value.get(selectedConvId.value) : null) || [];
  const internal = myId ? internalAll.filter(u => u.userId !== myId) : internalAll;
  if (!selectedConvId.value || !typingConvIds.value.has(selectedConvId.value)) {
    return internal;
  }
  const conv = selectedConv.value;
  const customerName = conv?.contact?.fullName || (conv?.threadType === 'group' ? 'Thành viên' : 'Khách hàng');
  return [
    { userId: '__customer__', userName: customerName },
    ...internal,
  ];
});

async function onAddReaction(msgId: string, reaction: string) {
  if (!selectedConvId.value) return;
  await addReaction(selectedConvId.value, msgId, reaction);
}
async function onRemoveReaction(msgId: string, reaction: string) {
  if (!selectedConvId.value) return;
  await removeReaction(selectedConvId.value, msgId, reaction);
}
const toast = useToast();

async function onDeleteMessage(msgId: string) {
  if (!selectedConvId.value) return;
  await deleteMessage(selectedConvId.value, msgId);
}
async function onUndoMessage(msgId: string) {
  if (!selectedConvId.value) return;
  try {
    await undoMessage(selectedConvId.value, msgId);
    toast.success('Đã thu hồi tin nhắn');
    await fetchMessages(selectedConvId.value);
  } catch (err: any) {
    toast.error(err?.response?.data?.error || 'Không thu hồi được tin');
  }
}
async function onEditMessage(msgId: string, content: string) {
  if (!selectedConvId.value) return;
  try {
    await editMessage(selectedConvId.value, msgId, content);
    toast.warning('Đã sửa trên CRM — KH ở Zalo vẫn thấy bản gốc');
    clearEditing();
    await fetchMessages(selectedConvId.value);
  } catch (err: any) {
    toast.error(err?.response?.data?.error || 'Không sửa được tin');
  }
}
async function onForwardMessage(msgId: string, targetIds: string[]) {
  if (!selectedConvId.value) return;
  try {
    await forwardMessage(selectedConvId.value, msgId, targetIds);
    toast.success(`Đã chuyển tiếp tới ${targetIds.length} hội thoại`);
  } catch (err: any) {
    toast.error(err?.response?.data?.error || 'Không chuyển tiếp được');
  }
}
function onCancelReplyEdit() {
  clearReplyTo();
  clearEditing();
}
function onTyping() {
  if (selectedConvId.value) sendTypingEvent(selectedConvId.value);
}
function onFilterAccount(id: string | null) {
  accountFilter.value = id;
  saveScope(inboxFilters.state.folderId, id); // nhớ Phạm vi xem qua reload
  fetchConversations();
}
function onFolderViewApplied(payload: { folderId: string | null; accountId: string | null }) {
  inboxFilters.setFolder(payload.folderId);
  accountFilter.value = payload.accountId;
  saveScope(payload.folderId, payload.accountId); // nhớ Phạm vi xem qua reload
  fetchConversations();
}
function onFiltersUpdate(params: Record<string, string>) {
  extraFilters.value = { ...extraFilters.value, ...params };
  fetchConversations();
}
function onConversationMoved(_id: string, _tab: string) {
  // bypassCache: conv vừa move qua tab khác → cache cũ sẽ flicker conv tại tab cũ
  fetchConversations({ bypassCache: true });
  // Move có thể đẩy conv chưa đọc vào/ra tab Ưu tiên → cập nhật badge đậm.
  void refreshPriorityUnread();
}

// Xóa mềm hội thoại từ cột 2: gỡ optimistic khỏi list, rời conv nếu đang mở,
// rồi refetch (bypassCache để khỏi flicker conv đã ẩn) + cập nhật badge Ưu tiên.
function onConversationDeleted(id: string) {
  const idx = conversations.value.findIndex((c) => c.id === id);
  if (idx !== -1) conversations.value.splice(idx, 1);
  if (selectedConvId.value === id) {
    router.push({ name: 'Chat' }).catch(() => {});
  }
  fetchConversations({ bypassCache: true });
  void refreshPriorityUnread();
}

// Khi user tạo conv mới từ "Tin nhắn mới" dialog → refresh list + nav vào conv đó.
async function onComposeOpened(conversationId: string) {
  await fetchConversations();
  router.push({ name: 'Chat', params: { convId: conversationId } });
}

// Sprint v3 Tuần 3 Row 6.9 (2026-06-03): sale switch nick trong header chat.
// Conv mới có thể chưa nằm trong list 100 → refresh trước khi push.
async function onSwitchToNickConv(convId: string) {
  // Nếu conv chưa nằm trong list (KH chưa từng chat qua nick mới) → refresh để list có
  if (!conversations.value.find(c => c.id === convId)) {
    await fetchConversations();
  }
  router.push({ name: 'Chat', params: { convId } });
}

// Responsive layout state:
// - Focused 2-column (+ optional 3rd Contact Details column) layout on desktop
// - Filter panel opens cleanly as a floating popover (desktop) or bottom sheet (mobile)
const compactPanelQuery = window.matchMedia?.('(max-width: 1199px)');
const showContactPanel = ref(false);
const scopeOpen = ref(false);
const scopeSidebar = ref<InstanceType<typeof ConversationFilterSidebar> | null>(null);

const scopeLabel = computed(() => {
  if (currentAccount.value) return currentAccount.value.displayName || 'Nick Zalo';
  const folderId = inboxFilters.state.folderId;
  if (folderId) {
    const f = inboxFilters.folders.value.find((item: any) => item.id === folderId);
    if (f) return f.name;
  }
  return 'Toàn bộ';
});
const isScoped = computed(() => !!(currentAccount.value || inboxFilters.state.folderId));

function toggleSortMode() {
  inboxFilters.setSortMode(
    inboxFilters.state.sortMode === 'unread-first' ? 'recent' : 'unread-first',
  );
}

function closeScope() {
  if (!scopeOpen.value) return;
  scopeOpen.value = false;
  nextTick(() => {
    const trigger = document.querySelector<HTMLButtonElement>('[aria-controls="chat-scope"]');
    trigger?.focus();
  });
}

function onEscapeKey() {
  if (scopeOpen.value) closeScope();
  else if (showContactPanel.value && compactPanelQuery?.matches) showContactPanel.value = false;
}

async function toggleScope() {
  if (scopeOpen.value) {
    closeScope();
    return;
  }
  scopeOpen.value = true;
  await nextTick();
  scopeSidebar.value?.$el.querySelector('button')?.focus();
}

const listRef = ref<{ focusConversation: (id: string) => void } | null>(null);

function onLayoutChange() {
  if (compactPanelQuery?.matches) showContactPanel.value = false;
}

const { pendingMessages, enqueue, flush } = useOfflineQueue();

const visibleMessages = computed(() => {
  if (!isMobile.value || !pendingMessages.value.length) return messages.value;
  const pending = pendingMessages.value
    .filter(p => p.conversationId === selectedConvId.value)
    .map(p => ({
      id: p.id,
      content: p.content,
      contentType: 'text',
      senderType: 'self',
      senderName: null,
      sentAt: p.createdAt,
      isDeleted: false,
      zaloMsgId: null,
      albumKey: null,
      albumIndex: null,
      albumTotal: null,
      _pending: true,
    }));
  return [...messages.value, ...pending];
});

async function handleSend(
  content: string,
  replyMessageId?: string | null,
  styles?: Array<{ st: string; start: number; len: number }>,
  mentions?: Array<{ uid: string; pos: number; len: number }>,
) {
  if (!selectedConvId.value) return;
  if (isMobile.value && !navigator.onLine) {
    enqueue(selectedConvId.value, content);
    return;
  }
  await sendMessage(content, replyMessageId, styles, mentions);
}

// Flush queue when coming back online
function onOnline() {
  void flush(sendMessageTo);
}

// 2026-06-12 (anh chốt): nút "Chèn từ kho" ở composer cột 3 → mở cột 4 sang tab Media.
// Panel render bằng v-if nên nếu đang ẩn phải bật + chờ nextTick rồi mới gọi setMainTab.
const contactPanelRef = ref<{ setMainTab: (t: 'profile' | 'media' | 'ai' | 'followup') => void } | null>(null);
async function onOpenMediaTab() {
  if (!showContactPanel.value) {
    showContactPanel.value = true;
    await nextTick();
  }
  contactPanelRef.value?.setMainTab('media');
}

// ════════ URL routing: /chat/:convId — deep-link hội thoại ════════
/** Khi user click 1 conv → push URL /chat/:id (watcher bên dưới sẽ trigger selectConversation) */
function onSelectConv(convId: string) {
  if (route.params.convId === convId) {
    // Click lại conv đang mở → vẫn refresh messages
    // 2026-06-12 — sau khi đọc (mark-read), refresh badge "Ưu tiên" để chấm đỏ/đậm
    // tắt khi đã đọc hết. selectConversation async (mark-read bên trong) → chờ xong.
    void selectConversation(convId).then(() => refreshPriorityUnread());
    return;
  }
  router.push({ name: 'Chat', params: { convId } });
}

// Watch route → select conv khi convId thay đổi (deep-link, back/forward, mới click)
// work-scope 2026-06-15 — FIX BUG NHẢY NICK: nếu hội thoại mở thuộc nick NGOÀI scope
// (vd từ Friend bấm chat khách nick B trong khi đang khóa nick A) → đặt scope = nick B
// rồi RELOAD trang (Anh chốt: state sạch). Nick TRONG scope → luồng tự thông (không reload).
// Đặt adopt-scope Ở ĐÂY (watcher), KHÔNG trong selectConversation (selectConversation có
// nhiều caller: onSelectConv/onLabelsSynced/onSwitchToNickConv — tránh adopt nhầm). Eng-review.
watch(
  () => route.params.convId,
  (id) => {
    scopeOpen.value = false;
    if (!id && selectedConvId.value) {
      const previous = selectedConvId.value;
      selectedConvId.value = null;
      onCancelReplyEdit();
      if (isMobile.value) nextTick(() => listRef.value?.focusConversation?.(previous));
    }
    if (typeof id === 'string' && id && id !== selectedConvId.value) {
      onCancelReplyEdit();
      void selectConversation(id).then(() => {
        // Sau resolve: selectedConv đã có (từ list HOẶC selectedConvDetail). Đọc nick của nó.
        const convNick = (selectedConv.value as any)?.zaloAccount?.id as string | undefined;
        if (shouldAdoptNickScope(workScope.accountIds.value, convNick) && convNick) {
          // setScope idempotent (đã check shouldAdopt → chắc chắn đổi). Persist localStorage
          // rồi reload → restoreScope nạp scope mới → cột 2 + cột 3 đều đúng nick B (hết split-brain).
          workScope.setScope([convNick]);
          window.location.reload();
          return;
        }
        refreshPriorityUnread();
      });
    }
  },
  { immediate: false },
);

// Phase 2026-05-30 — Mở chat từ lead Facebook (/chat?compose=SĐT). Truyền xuống
// ConversationList để tự mở "Tin nhắn mới" + điền sẵn SĐT → dialog tự lookup Zalo + tạo hội thoại.
const autoComposePhone = computed(() => {
  const c = route.query.compose;
  return typeof c === 'string' ? c : '';
});

// Watch query.contactId — khi nav từ Contacts/Friends qua /chat?contactId=xxx
// Resolve sang convId qua conversations list, rồi redirect /chat/:convId.
watch(
  [() => route.query.contactId, conversations],
  ([contactId, convs]) => {
    if (!contactId || typeof contactId !== 'string') return;
    if (!Array.isArray(convs) || !convs.length) return;
    const match = convs.find(c => c.contact?.id === contactId && c.threadType === 'user');
    if (match) {
      router.replace({ name: 'Chat', params: { convId: match.id } });
    }
  },
  { deep: false, immediate: false },
);

// Listener cho zalo-labels-synced custom event (dispatch từ MessageThread sau khi
// touch/assign/sync labels). Refetch conversation detail để update friendship.zaloLabels.
function onLabelsSynced() {
  if (selectedConvId.value) {
    selectConversation(selectedConvId.value);
  }
}

let chatMounted = false;
onMounted(async () => {
  chatMounted = true;
  compactPanelQuery?.addEventListener('change', onLayoutChange);
  if (isMobile.value) window.addEventListener('online', onOnline);
  await fetchZaloAccounts();
  if (!chatMounted) return;
  // 2026-06-09 — khôi phục Phạm vi xem đã lưu (validate quyền nick) TRƯỚC khi fetch
  // conversations, để lần đầu load đúng scope đã chọn thay vì ALL rồi mới đổi.
  restoreScope();
  extraFilters.value = inboxFilters.buildQueryParams();
  fetchConversations();
  void fetchPriorityUnread(); // badge đậm tab Ưu tiên — load NGAY lúc mount (không debounce)
  void fetchFollowingPairs(); // theo dõi — Set để cột 2 hiện chuông (anh chốt 2026-06-15)
  fetchAiConfig();
  initSocket(() => {
    refreshPriorityUnread();
    void fetchFollowingPairs();
  });
  registerSocketListeners(getSocket());
  // 2026-06-06 (Anh chốt): listen 'friend:updated' để sync realtime giai đoạn KH
  // cross-device. BE emit patch.statusId cho mọi friend của contact khi đổi trạng thái.
  // Cập nhật conversations[].contact.statusId → cột 3 (DealStageSelector watch) + cột 4 đổi ngay.
  const _socket = getSocket();
  if (_socket) {
    _socket.on('friend:updated', (p: {
      contactId?: string;
      zaloUidInNick?: string;
      patch?: { statusId?: string | null; zaloLabels?: Array<{ id?: number; name?: string; color?: string }> };
    }) => {
      if (!p?.contactId || !p.patch) return;
      // statusId → cột 3 (DealStageSelector watch) + cột 4 đổi ngay (toàn bộ friend của contact).
      if ('statusId' in p.patch) {
        for (const conv of conversations.value) {
          if ((conv as any).contact?.id === p.contactId) {
            (conv as any).contact.statusId = p.patch.statusId ?? null;
          }
        }
      }
      // 2026-06-06 (Anh chốt) — Tag Zalo Real realtime: BE emit patch.zaloLabels khi sync/assign.
      // Match theo (contactId × zaloUidInNick = externalThreadId) — KHÔNG ghi đè mọi friend của
      // contact, vì per-nick UID rule: cùng KH nhiều friend rows, mỗi nick label riêng.
      // Cột 2 (ConversationList.displayTags) đọc friendship.zaloLabels → tự re-render.
      if ('zaloLabels' in p.patch && Array.isArray(p.patch.zaloLabels)) {
        for (const conv of conversations.value) {
          const c = conv as any;
          if (c.contact?.id !== p.contactId) continue;
          // Khớp đúng friend row qua thread id (nếu BE gửi kèm), fallback theo contact.
          if (p.zaloUidInNick && c.externalThreadId && c.externalThreadId !== p.zaloUidInNick) continue;
          if (!c.friendship) c.friendship = {};
          c.friendship.zaloLabels = p.patch.zaloLabels;
        }
      }
    });
  }
  // Nếu URL đã có /chat/:convId → select luôn (deep-link)
  const initId = route.params.convId;
  if (typeof initId === 'string' && initId) {
    selectConversation(initId);
  }
  window.addEventListener('zalo-labels-synced', onLabelsSynced);
  // 2026-06-12 — tin mới đến (use-chat bắn 'chat:inbound-message') → refresh badge tab
  // "Ưu tiên". Cần vì conv tab Ưu tiên không nằm trong list tab đang xem nên socket
  // không cập nhật được badge tại chỗ. refreshPriorityUnread đã debounce 400ms.
  window.addEventListener('chat:inbound-message', refreshPriorityUnread);
});
onUnmounted(() => {
  chatMounted = false;
  compactPanelQuery?.removeEventListener('change', onLayoutChange);
  window.removeEventListener('online', onOnline);
  if (priorityUnreadTimer) clearTimeout(priorityUnreadTimer);
  if (filterApplyTimer) clearTimeout(filterApplyTimer);
  clearTimeout(searchTimeout);
  destroySocket();
  window.removeEventListener('zalo-labels-synced', onLabelsSynced);
  window.removeEventListener('chat:inbound-message', refreshPriorityUnread);
});

// Đổi trạng thái ở cột 4 (panel) → cập nhật selectedConv.contact.statusId → cột 3 sync (cùng tab).
function onPanelStatusChanged(statusId: string | null) {
  if (selectedConv.value?.contact) {
    (selectedConv.value.contact as { statusId?: string | null }).statusId = statusId;
  }
}

let searchTimeout: ReturnType<typeof setTimeout>;
watch(searchQuery, () => {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(() => fetchConversations(), 300);
});
</script>

<style scoped>
.smax-chat-grid {
  --conv-col-w: clamp(300px, 28vw, 370px);
  display: grid;
  grid-template-columns: var(--conv-col-w) minmax(0, 1fr);
  height: calc(100dvh - var(--smax-topnav-h, 50px));
  position: relative;
  overflow: hidden;
  background: var(--pilot-surface, #ffffff);
}

.smax-conv-col, .smax-msg-col, .smax-info-col { min-width: 0; min-height: 0; overflow: hidden; }
.smax-conv-col {
  grid-column: 1; grid-row: 1;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--pilot-border, #e7eaf0);
  background: var(--pilot-surface, #ffffff);
}
.smax-msg-col {
  grid-column: 2; grid-row: 1;
  background: var(--pilot-surface-muted, #f7f9fc);
}
.smax-conv-col > :deep(.conv-list) { flex: 1; min-height: 0; }

/* work-scope 2026-06-15 — 1 DÒNG "N tin ở M nick khác" ở đầu cột */
.out-of-scope-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 12px;
  background: var(--pilot-accent-softer, #f2f8fc);
  border: none;
  border-bottom: 1px solid color-mix(in srgb, var(--pilot-accent, #1786be) 20%, transparent);
  font-size: 12px;
  font-weight: 600;
  color: var(--pilot-accent-deep, #0b5880);
  cursor: pointer;
  text-align: left;
}
.out-of-scope-bar:hover { background: var(--pilot-accent-soft, #e4f1f8); }
.out-of-scope-bar .oos-icon { color: var(--pilot-accent, #1786be); }
.out-of-scope-bar .oos-text { line-height: 1.2; }

/* FIX socket-chết v2 — banner mất kết nối realtime ở đầu cột */
.realtime-offline-banner {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 500;
  color: #92400e;
  background: #fef3c7;
  border-bottom: 1px solid #fde68a;
}
.realtime-offline-banner .dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #f59e0b;
  animation: rt-pulse 1.2s ease-in-out infinite;
}
@keyframes rt-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}

.scope-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(15, 23, 42, 0.14);
  z-index: 34;
}

/* Desktop Filter Popover (cleanly anchored, zero column crowding) */
.smax-chat-grid > :deep(#chat-scope) {
  position: absolute;
  top: 48px;
  left: 14px;
  width: 380px;
  max-width: calc(100vw - 28px);
  height: auto;
  max-height: min(620px, calc(100dvh - 116px));
  z-index: 40;
  border-radius: 12px;
  border: 1px solid var(--pilot-border, #e7eaf0);
  box-shadow: 0 18px 44px rgba(15, 23, 42, 0.16), 0 4px 12px rgba(15, 23, 42, 0.06);
}

/* Desktop (>= 1200px): dock Contact Info Panel as Column 3 cleanly */
@media (min-width: 1200px) {
  .smax-chat-grid.info-open {
    grid-template-columns: var(--conv-col-w) minmax(0, 1fr) 316px;
  }
  .smax-info-col {
    grid-column: 3;
    grid-row: 1;
    border-left: 1px solid var(--pilot-border, #e7eaf0);
    position: static;
    width: auto;
    height: 100%;
    box-shadow: none;
  }
}

/* Narrow Tablet (768px–1199px): Contact Info slides cleanly from right */
@media (max-width: 1199px) {
  .smax-info-col {
    position: absolute;
    inset: 0 0 0 auto;
    width: min(340px, 100%);
    height: 100%;
    z-index: 30;
    border-left: 1px solid var(--pilot-border, #e7eaf0);
    box-shadow: -8px 0 28px rgba(15, 23, 42, 0.14);
  }
}

@media (max-width: 767px) {
  .smax-chat-grid {
    display: flex;
    flex-direction: column;
    height: calc(100dvh - 48px - 56px - env(safe-area-inset-bottom, 0px));
  }
  .smax-chat-grid.has-thread {
    height: calc(100dvh - 48px);
  }
  .smax-conv-col, .smax-msg-col {
    flex: 1;
    min-height: 0;
    border-right: none;
  }
  .scope-backdrop {
    position: fixed;
    inset: 0;
    z-index: 109;
    background: rgba(15, 23, 42, 0.36);
    backdrop-filter: blur(1px);
  }
  .smax-chat-grid > :deep(#chat-scope) {
    position: fixed;
    inset: auto 0 0 0;
    left: 0;
    top: auto;
    z-index: 110;
    width: 100%;
    max-width: 100%;
    max-height: 86dvh;
    padding-bottom: env(safe-area-inset-bottom, 0px);
    border-radius: 16px 16px 0 0;
    border-bottom: 0;
    box-shadow: 0 -12px 36px rgba(15, 23, 42, 0.22);
  }
  .smax-info-col {
    width: 100%;
    z-index: 105;
  }
}

@media (prefers-reduced-motion: reduce) {
  .realtime-offline-banner .dot { animation: none; }
}
</style>
