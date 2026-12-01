<template>
  <aside class="filter-panel" role="dialog" aria-label="Bộ lọc hội thoại" @click.stop>
    <!-- Header -->
    <header class="fp-header">
      <div class="fp-title-wrap">
        <SlidersHorizontalIcon :size="15" :stroke-width="2.1" class="fp-title-ic" />
        <span class="fp-title">Bộ lọc</span>
        <span v-if="filters.activeFilterChips.value.length > 0" class="fp-count-pill">
          {{ filters.activeFilterChips.value.length }}
        </span>
      </div>
      <div class="fp-header-actions">
        <PrivacyLockBadge v-if="canUsePrivacy" @click="onLockBadgeClick" />
        <button
          v-if="filters.hasActiveFilter.value"
          type="button"
          class="fp-reset-link"
          @click="filters.clearAll"
        >
          Xoá lọc
        </button>
        <button
          type="button"
          class="fp-close-btn"
          title="Đóng bộ lọc"
          aria-label="Đóng bộ lọc"
          @click="$emit('close')"
        >
          <XIcon :size="16" :stroke-width="2" />
        </button>
      </div>
    </header>

    <PrivacyUnlockOtpModal
      :open="privacyDialogOpen"
      @close="privacyDialogOpen = false"
      @unlocked="privacyDialogOpen = false"
    />

    <!-- Quick Context: Scope + Lead Pool + Presets -->
    <div class="fp-context">
      <button class="fp-scope-btn" type="button" @click="$emit('manage-folders')" :title="folderPickerTitle">
        <div class="fp-thumb">
          <template v-if="selectedAccount">
            <div class="single" :style="avatarStyle(selectedAccount, 0)">
              <span v-if="!selectedAccount.avatarUrl">{{ initials(selectedAccount.displayName) }}</span>
            </div>
          </template>
          <template v-else-if="selectedFolder && selectedFolder.members.length > 0">
            <div
              v-for="(m, idx) in selectedFolder.members.slice(0, 2)"
              :key="m.id"
              class="av"
              :class="`av-${idx}`"
              :style="avatarStyle(m, idx)"
            ><span v-if="!m.avatarUrl">{{ initials(m.displayName) }}</span></div>
          </template>
          <template v-else>
            <div class="single all-thumb"><GlobeIcon :size="14" :stroke-width="2" /></div>
          </template>
        </div>
        <div class="fp-scope-meta">
          <span class="fp-scope-name">{{ folderPickerName }}</span>
          <span class="fp-scope-sub">
            <template v-if="selectedAccount">{{ folderSubLabel }}</template>
            <template v-else>
              <span class="nk-dot nk-on"></span>{{ scopeNickCounts.online }} online
              <span class="nk-gap">·</span>
              <span class="nk-dot nk-off"></span>{{ scopeNickCounts.offline }} offline
            </template>
          </span>
        </div>
        <span class="fp-scope-change">Đổi</span>
      </button>

      <div class="fp-nhan-khach">
        <LeadFloatingButton inline />
      </div>

      <!-- Saved presets -->
      <div class="saved-bar">
        <span class="saved-label"><StarIcon :size="13" :stroke-width="2" /></span>
        <button
          v-for="preset in filters.presets.value"
          :key="preset.id"
          type="button"
          class="saved-chip"
          :class="{ active: filters.activePresetId.value === preset.id }"
          @click="filters.applyPreset(preset)"
          :title="preset.name"
        >{{ preset.emoji || '⭐' }} {{ preset.name }}</button>
        <button class="saved-chip add" type="button" @click="onCreatePreset">+ Lưu bộ lọc</button>
      </div>
    </div>

    <!-- Scrollable Filter Sections -->
    <div class="fp-body">
      <!-- TAG -->
      <section class="section" :class="{ collapsed: !sectionsOpen.tag }">
        <header
          class="section-header"
          :title="TIPS.tag"
          tabindex="0"
          role="button"
          :aria-expanded="sectionsOpen.tag"
          @click="toggleSection('tag')"
          @keydown.enter.prevent="toggleSection('tag')"
          @keydown.space.prevent="toggleSection('tag')"
        >
          <div class="left"><Tag :size="14" :stroke-width="2" class="sec-ic" /><span>Nhãn (Tag)</span></div>
          <div class="right">
            <span v-if="tagActiveCount > 0" class="count-badge">{{ tagActiveCount }}</span>
            <span class="chevron"><ChevronDownIcon :size="14" :stroke-width="2" /></span>
          </div>
        </header>
        <div class="section-body">
          <div v-if="totalTagDefsCount > 8" class="tag-search">
            <SearchIcon :size="13" :stroke-width="2" class="ic" />
            <input v-model="tagSearch" type="text" placeholder="Tìm nhãn..." aria-label="Tìm nhãn" />
            <button v-if="tagSearch" type="button" class="tag-search-clear" @click="tagSearch = ''" aria-label="Xoá tìm kiếm">
              <XIcon :size="12" :stroke-width="2" />
            </button>
          </div>

          <div v-if="filteredCrmTags.length > 0" class="subsection-label">
            Tag CRM ({{ crmTagsList.length }})
            <span v-if="filters.state.tagsCrm.length > 0" class="sub-selected">· {{ filters.state.tagsCrm.length }} đã chọn</span>
          </div>
          <div v-if="filteredCrmTags.length > 0" class="tag-pill-row scroll">
            <button
              v-for="tag in filteredCrmTags"
              :key="`crm-${tag.id}`"
              type="button"
              class="tag-pill"
              :class="{ selected: filters.state.tagsCrm.includes(tag.name) }"
              @click="toggleCrmTag(tag.name)"
            >
              <span v-if="tag.emoji">{{ tag.emoji }}</span>
              {{ tag.name }}
            </button>
          </div>

          <div v-if="filteredZaloTags.length > 0" class="subsection-label">
            Tag Zalo ({{ zaloTagsList.length }})
            <span v-if="filters.state.tagsZalo.length > 0" class="sub-selected">· {{ filters.state.tagsZalo.length }} đã chọn</span>
          </div>
          <div v-if="filteredZaloTags.length > 0" class="tag-pill-row scroll">
            <button
              v-for="tag in filteredZaloTags"
              :key="`zalo-${tag.id}`"
              type="button"
              class="tag-pill zalo"
              :class="{ selected: filters.state.tagsZalo.includes(displayTagName(tag.name)) }"
              @click="toggleZaloTag(displayTagName(tag.name))"
            >
              <span class="zalo-dot"></span>
              {{ displayTagName(tag.name) }}
            </button>
          </div>

          <div v-if="tagSearch && filteredCrmTags.length === 0 && filteredZaloTags.length === 0" class="tag-empty">
            Không tìm thấy nhãn "{{ tagSearch }}"
          </div>

          <div class="subsection-label">Auto-tag</div>
          <div class="tag-pill-row">
            <button
              v-for="at in AUTO_TAGS"
              :key="at.key"
              type="button"
              class="tag-pill"
              :class="{ selected: filters.state.autoTags.includes(at.key) }"
              :title="at.tip"
              @click="toggleAutoTag(at.key)"
            >{{ at.icon }} {{ at.label }}</button>
          </div>
        </div>
      </section>

      <!-- TIN NHẮN (user vs bot) -->
      <section v-if="!isGroupTab" class="section" :class="{ collapsed: !sectionsOpen.message }">
        <header
          class="section-header"
          :title="TIPS.message"
          tabindex="0"
          role="button"
          :aria-expanded="sectionsOpen.message"
          @click="toggleSection('message')"
          @keydown.enter.prevent="toggleSection('message')"
          @keydown.space.prevent="toggleSection('message')"
        >
          <div class="left"><InboxIcon :size="14" :stroke-width="2" class="sec-ic" /><span>Trạng thái trả lời</span></div>
          <div class="right">
            <span v-if="messageActiveCount > 0" class="count-badge">{{ messageActiveCount }}</span>
            <span class="chevron"><ChevronDownIcon :size="14" :stroke-width="2" /></span>
          </div>
        </header>
        <div class="section-body">
          <div
            v-for="m in MESSAGE_REPLY_STATES"
            :key="m.key"
            class="event-row"
            :class="{ checked: filters.state.messageReplyState === m.key }"
            :title="m.tip"
            @click="selectMessageReplyState(m.key)"
          >
            <div class="left"><span class="icon"><component :is="m.icon" :size="14" :stroke-width="2" /></span><span class="lbl">{{ m.label }}</span></div>
            <span v-if="eventCounts[m.countKey] > 0" class="right-count" :class="{ red: m.key === 'bot_no_sale' }">{{ eventCounts[m.countKey] }}</span>
          </div>
        </div>
      </section>

      <!-- SALE PHỤ TRÁCH -->
      <section class="section" :class="{ collapsed: !sectionsOpen.sale }">
        <header
          class="section-header"
          :title="TIPS.sale"
          tabindex="0"
          role="button"
          :aria-expanded="sectionsOpen.sale"
          @click="toggleSection('sale')"
          @keydown.enter.prevent="toggleSection('sale')"
          @keydown.space.prevent="toggleSection('sale')"
        >
          <div class="left"><UserRoundCog :size="14" :stroke-width="2" class="sec-ic" /><span>Sale phụ trách</span></div>
          <div class="right">
            <span v-if="saleActiveCount > 0" class="count-badge">{{ saleActiveCount }}</span>
            <span class="chevron"><ChevronDownIcon :size="14" :stroke-width="2" /></span>
          </div>
        </header>
        <div class="section-body">
          <div class="sale-grid">
            <button type="button" class="radio-pill" :class="{ active: filters.state.saleAssigneeId === null }" :title="TIPS.saleMe" @click="filters.state.saleAssigneeId = null">
              Tôi ({{ currentUserName || 'Tôi' }})
            </button>
            <button type="button" class="radio-pill" :class="{ active: filters.state.saleAssigneeId === 'all' }" :title="TIPS.saleAll" @click="filters.state.saleAssigneeId = 'all'">
              Tất cả sale
            </button>
            <button type="button" class="radio-pill" :class="{ active: filters.state.saleAssigneeId === 'unassigned' }" :title="TIPS.saleNone" @click="filters.state.saleAssigneeId = 'unassigned'">
              Chưa giao
            </button>
          </div>
        </div>
      </section>

      <!-- ĐIỂM & TRẠNG THÁI -->
      <section class="section" :class="{ collapsed: !sectionsOpen.score }">
        <header
          class="section-header"
          :title="TIPS.score"
          tabindex="0"
          role="button"
          :aria-expanded="sectionsOpen.score"
          @click="toggleSection('score')"
          @keydown.enter.prevent="toggleSection('score')"
          @keydown.space.prevent="toggleSection('score')"
        >
          <div class="left"><Gauge :size="14" :stroke-width="2" class="sec-ic" /><span>Điểm &amp; Giai đoạn</span></div>
          <div class="right">
            <span v-if="scoreActiveCount > 0" class="count-badge">{{ scoreActiveCount }}</span>
            <span class="chevron"><ChevronDownIcon :size="14" :stroke-width="2" /></span>
          </div>
        </header>
        <div class="section-body">
          <div class="subsection-label" :title="TIPS.leadScore">Điểm tiềm năng: {{ filters.state.scoreMin ?? 0 }} — {{ filters.state.scoreMax ?? 100 }}</div>
          <div class="score-wrap">
            <div class="score-row">
              <input
                class="score-input"
                type="number"
                min="0"
                max="100"
                :value="filters.state.scoreMin ?? 0"
                @change="onScoreMinChange(($event.target as HTMLInputElement).valueAsNumber)"
              />
              <div class="score-track" :aria-hidden="true">
                <div class="score-fill" :style="scoreFillStyle"></div>
              </div>
              <input
                class="score-input"
                type="number"
                min="0"
                max="100"
                :value="filters.state.scoreMax ?? 100"
                @change="onScoreMaxChange(($event.target as HTMLInputElement).valueAsNumber)"
              />
            </div>
            <div class="score-tiers">
              <button
                v-for="tier in SCORE_TIERS"
                :key="tier.key"
                type="button"
                class="score-tier-btn"
                :class="{ active: filters.state.scoreTier === tier.key }"
                :title="tier.tip"
                @click="onSelectScoreTier(tier.key)"
              >{{ tier.label }}</button>
            </div>
          </div>

          <div v-if="orgStatuses.length > 0" class="subsection-label" :title="TIPS.stage">Trạng thái KH</div>
          <div v-if="orgStatuses.length > 0" class="stage-chips">
            <button
              v-for="st in orgStatuses"
              :key="st.id"
              type="button"
              class="stage-chip"
              :class="{ selected: filters.state.stages.includes(st.id) }"
              :style="filters.state.stages.includes(st.id) && st.color ? { borderColor: st.color, color: st.color } : {}"
              :title="`Lọc KH ở trạng thái: ${st.name}`"
              @click="toggleStage(st.id)"
            ><span v-if="st.color" class="st-dot" :style="{ background: st.color }"></span>{{ st.name }}</button>
          </div>

          <div class="subsection-label" :title="TIPS.stuckDuration">Thời gian đình trệ</div>
          <div class="radio-bar">
            <button
              type="button"
              class="radio-pill"
              :class="{ active: filters.state.stuckDuration === null }"
              @click="filters.state.stuckDuration = null"
            >Tất cả</button>
            <button
              v-for="dur in STUCK_DURATIONS"
              :key="dur"
              type="button"
              class="radio-pill"
              :class="{ active: filters.state.stuckDuration === dur }"
              @click="filters.state.stuckDuration = dur"
            >{{ dur }}</button>
          </div>
        </div>
      </section>

      <!-- THỜI GIAN -->
      <section class="section" :class="{ collapsed: !sectionsOpen.time }">
        <header
          class="section-header"
          :title="TIPS.time"
          tabindex="0"
          role="button"
          :aria-expanded="sectionsOpen.time"
          @click="toggleSection('time')"
          @keydown.enter.prevent="toggleSection('time')"
          @keydown.space.prevent="toggleSection('time')"
        >
          <div class="left"><Clock :size="14" :stroke-width="2" class="sec-ic" /><span>Thời gian &amp; Chờ phản hồi</span></div>
          <div class="right">
            <span v-if="timeActiveCount > 0" class="count-badge">{{ timeActiveCount }}</span>
            <span class="chevron"><ChevronDownIcon :size="14" :stroke-width="2" /></span>
          </div>
        </header>
        <div class="section-body">
          <div class="subsection-label" :title="TIPS.lastMessage">Tin nhắn cuối</div>
          <div class="radio-bar">
            <button
              v-for="win in LAST_MESSAGE_OPTIONS"
              :key="win.key"
              type="button"
              class="radio-pill"
              :class="{ active: filters.state.lastMessageWithin === win.key }"
              @click="toggleLastMessage(win.key)"
            >{{ win.label }}</button>
          </div>

          <div class="subsection-label" style="margin-top:8px;">Cờ tương tác</div>
          <div class="check-row" :class="{ checked: filters.state.customerWaitingReply }" :title="TIPS.customerWaiting" @click="filters.state.customerWaitingReply = !filters.state.customerWaitingReply">
            <div class="left"><span class="checkbox"></span><span class="label">KH chờ sale reply</span></div>
          </div>
          <div class="check-row" :class="{ checked: filters.state.saleWaitingReply }" :title="TIPS.saleWaiting" @click="filters.state.saleWaitingReply = !filters.state.saleWaitingReply">
            <div class="left"><span class="checkbox"></span><span class="label">Sale chờ KH reply</span></div>
          </div>
        </div>
      </section>

      <!-- SỰ KIỆN SẮP TỚI -->
      <section class="section" :class="{ collapsed: !sectionsOpen.event }">
        <header
          class="section-header"
          :title="TIPS.event"
          tabindex="0"
          role="button"
          :aria-expanded="sectionsOpen.event"
          @click="toggleSection('event')"
          @keydown.enter.prevent="toggleSection('event')"
          @keydown.space.prevent="toggleSection('event')"
        >
          <div class="left"><CalendarClock :size="14" :stroke-width="2" class="sec-ic" /><span>Sự kiện sắp tới</span></div>
          <div class="right">
            <span v-if="eventActiveCount > 0" class="count-badge">{{ eventActiveCount }}</span>
            <span class="chevron"><ChevronDownIcon :size="14" :stroke-width="2" /></span>
          </div>
        </header>
        <div class="section-body">
          <div class="event-row" :class="{ checked: filters.state.birthdayWithin7d }" :title="TIPS.birthday" @click="filters.state.birthdayWithin7d = !filters.state.birthdayWithin7d">
            <div class="left"><span class="icon"><CakeIcon :size="14" :stroke-width="2" /></span><span class="lbl">Sinh nhật 7 ngày tới</span></div>
            <span v-if="eventCounts.birthday > 0" class="right-count">{{ eventCounts.birthday }}</span>
          </div>
          <div class="event-row" :class="{ checked: filters.state.appointmentWithin24h }" :title="TIPS.apptSoon" @click="filters.state.appointmentWithin24h = !filters.state.appointmentWithin24h">
            <div class="left"><span class="icon"><PhoneIcon :size="14" :stroke-width="2" /></span><span class="lbl">Lịch hẹn 24h tới</span></div>
            <span v-if="eventCounts.appointmentSoon > 0" class="right-count amber">{{ eventCounts.appointmentSoon }}</span>
          </div>
          <div class="event-row" :class="{ checked: filters.state.appointmentOverdue }" :title="TIPS.apptOverdue" @click="filters.state.appointmentOverdue = !filters.state.appointmentOverdue">
            <div class="left"><span class="icon"><AlertTriangleIcon :size="14" :stroke-width="2" /></span><span class="lbl">Hẹn quá hạn</span></div>
            <span v-if="eventCounts.appointmentOverdue > 0" class="right-count">{{ eventCounts.appointmentOverdue }}</span>
          </div>
        </div>
      </section>

      <!-- TƯƠNG TÁC -->
      <section class="section" :class="{ collapsed: !sectionsOpen.engagement }">
        <header
          class="section-header"
          :title="TIPS.engagement"
          tabindex="0"
          role="button"
          :aria-expanded="sectionsOpen.engagement"
          @click="toggleEngagementSection"
          @keydown.enter.prevent="toggleEngagementSection"
          @keydown.space.prevent="toggleEngagementSection"
        >
          <div class="left"><MessageCircleIcon :size="14" :stroke-width="2" class="sec-ic" /><span>Xu hướng tương tác</span></div>
          <div class="right">
            <span v-if="engagementActiveCount > 0" class="count-badge">{{ engagementActiveCount }}</span>
            <span class="chevron"><ChevronDownIcon :size="14" :stroke-width="2" /></span>
          </div>
        </header>
        <div class="section-body">
          <div class="tag-pill-row">
            <button
              v-for="p in ENGAGEMENT_PATTERNS"
              :key="p.key"
              type="button"
              class="tag-pill"
              :class="{ selected: filters.state.engagementPatterns.includes(p.key) }"
              :title="p.tip"
              @click="toggleEngagementPattern(p.key)"
            >{{ p.icon }} {{ p.label }}</button>
          </div>
        </div>
      </section>
    </div>

    <!-- Sticky Footer -->
    <footer class="fp-footer">
      <span class="fp-result-text"><strong>{{ resultCount }}</strong> hội thoại phù hợp</span>
      <div class="fp-footer-actions">
        <button v-if="filters.hasActiveFilter.value" type="button" class="fp-btn-ghost" @click="filters.clearAll">
          Xoá tất cả
        </button>
        <button type="button" class="fp-btn-primary" @click="$emit('close')">
          Xong
        </button>
      </div>
    </footer>
  </aside>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, reactive, watch } from 'vue';
import type {
  AccountFolder,
  AutoTagKey,
  ScoreTier,
  StuckDuration,
  LastMessageWithin,
  EngagementPatternKey,
  MessageReplyState,
} from '@/composables/use-inbox-filters';
import { cleanTagName } from '@/composables/use-crm-tag-defs';
import PrivacyLockBadge from '@/components/privacy/PrivacyLockBadge.vue';
import LeadFloatingButton from '@ee/lead-pool/components/LeadFloatingButton.vue';
import PrivacyUnlockOtpModal from '@/components/privacy/PrivacyUnlockOtpModal.vue';
import { usePrivacyStore } from '@/stores/privacy';
import { api } from '@/api/index';
import {
  SlidersHorizontal as SlidersHorizontalIcon,
  Tag,
  Gauge,
  Clock,
  CalendarClock,
  UserRoundCog,
  ChevronDown as ChevronDownIcon,
  X as XIcon,
  Search as SearchIcon,
  Globe as GlobeIcon,
  Star as StarIcon,
  MessageCircle as MessageCircleIcon,
  Bot as BotIcon,
  Cake as CakeIcon,
  Phone as PhoneIcon,
  AlertTriangle as AlertTriangleIcon,
  Inbox as InboxIcon,
  MailQuestion as MailQuestionIcon,
  MailCheck as MailCheckIcon,
} from 'lucide-vue-next';
import { useAuthStore } from '@/stores/auth';

const props = defineProps<{
  filters: any;
  workspaceName?: string;
  currentUserName?: string;
  currentUserId?: string;
  allAccountsCount?: number;
  totalUnread?: number;
  resultCount?: number;
  currentAccountId?: string | null;
  currentAccount?: { id: string; displayName: string | null; avatarUrl?: string | null; status: string } | null;
  accountStatuses?: { id: string; online: boolean }[];
}>();

defineEmits<{
  'manage-folders': [];
  'clear-account-filter': [];
  'change': [];
  'close': [];
}>();

const _privacyStore = usePrivacyStore();
const _authStore = useAuthStore();
const canUsePrivacy = computed(() => !!_authStore.user?.id);
const privacyDialogOpen = ref(false);
async function onLockBadgeClick(_wasUnlocked: boolean) {
  await _privacyStore.fetchStatus(true).catch(() => {});
  if (!_privacyStore.isUnlocked) {
    privacyDialogOpen.value = true;
  }
}

type SectionKey = 'tag' | 'message' | 'score' | 'time' | 'event' | 'sale' | 'engagement';
const SECTION_KEYS: SectionKey[] = ['tag', 'message', 'score', 'time', 'event', 'sale', 'engagement'];
const DEFAULT_OPEN: Record<SectionKey, boolean> = {
  tag: true,
  message: true,
  sale: true,
  score: false,
  time: false,
  event: false,
  engagement: false,
};
const sectionsOpen = reactive<Record<SectionKey, boolean>>({ ...DEFAULT_OPEN });
function toggleSection(k: SectionKey) {
  if (!SECTION_KEYS.includes(k)) return;
  sectionsOpen[k] = !sectionsOpen[k];
}

const selectedFolder = computed<AccountFolder | null>(() => {
  const id = props.filters.state.folderId;
  if (!id) return null;
  return (props.filters.folders.value as AccountFolder[]).find((f) => f.id === id) || null;
});

const selectedAccount = computed(() => {
  if (props.currentAccount) {
    return {
      id: props.currentAccount.id,
      displayName: props.currentAccount.displayName,
      avatarUrl: props.currentAccount.avatarUrl ?? null,
      status: props.currentAccount.status,
      zaloUid: null,
    };
  }
  if (!props.currentAccountId || !selectedFolder.value) return null;
  return selectedFolder.value.members.find((m) => m.id === props.currentAccountId) || null;
});

const folderSubLabel = computed(() => {
  if (selectedAccount.value) {
    const st = (props.accountStatuses || []).find((s) => s.id === selectedAccount.value!.id);
    const online = st ? st.online : selectedAccount.value.status === 'connected';
    return online ? 'Active · Nick Zalo' : 'Offline · Nick Zalo';
  }
  if (selectedFolder.value) return `${selectedFolder.value.members.length} nick`;
  return `${props.allAccountsCount || 0} nick`;
});

const scopeNickCounts = computed(() => {
  const statusMap = new Map((props.accountStatuses || []).map((s) => [s.id, s.online]));
  const ids: string[] = selectedFolder.value
    ? (selectedFolder.value.members as Array<{ id: string }>).map((m) => m.id)
    : (props.accountStatuses || []).map((s) => s.id);
  let online = 0;
  for (const id of ids) if (statusMap.get(id)) online++;
  return { online, offline: ids.length - online, total: ids.length };
});

const folderPickerName = computed(() => {
  if (selectedAccount.value) return selectedAccount.value.displayName || 'Nick Zalo';
  return selectedFolder.value?.name || 'ALL — Toàn bộ nick';
});

const folderPickerTitle = computed(() => {
  if (selectedAccount.value) return `Đang xem chat của nick ${selectedAccount.value.displayName}. Click để đổi.`;
  if (selectedFolder.value) return `Đang xem folder ${selectedFolder.value.name} (${selectedFolder.value.members.length} nick). Click để đổi.`;
  return 'Đang xem toàn bộ. Click để chọn folder hoặc nick cụ thể.';
});

type SidebarTag = { id: string; name: string; emoji: string | null; color: string | null; order: number };
const crmTagsList = ref<SidebarTag[]>([]);
const zaloTagsList = ref<SidebarTag[]>([]);

async function loadSidebarTags() {
  try {
    const params: Record<string, string> = {};
    if (props.filters.state.folderId) params.folderId = props.filters.state.folderId;
    if (props.currentAccountId) params.accountId = props.currentAccountId;
    const { data } = await api.get('/conversations/sidebar-tags', { params });
    crmTagsList.value = (data.crmTags || []).map((name: string, i: number) => ({
      id: `crm-${name}`, name, emoji: null, color: null, order: i,
    }));
    zaloTagsList.value = (data.zaloTags || []).map(
      (t: { name: string; color: string; emoji: string | null }, i: number) => ({
        id: `zalo-${i}-${t.name}`, name: t.name, emoji: t.emoji, color: t.color, order: i,
      }),
    );
  } catch { /* silent */ }
}

const totalTagDefsCount = computed(() => crmTagsList.value.length + zaloTagsList.value.length);
function displayTagName(n: string): string {
  return cleanTagName(n);
}

const tagSearch = ref('');
function rankTag(tag: SidebarTag, selectedSet: Set<string>): number {
  const isSelected = selectedSet.has(tag.name) || selectedSet.has(cleanTagName(tag.name));
  return isSelected ? 0 : 1;
}

const filteredCrmTags = computed<SidebarTag[]>(() => {
  const q = tagSearch.value.trim().toLowerCase();
  const selected = new Set(props.filters.state.tagsCrm as string[]);
  const list = q ? crmTagsList.value.filter((t) => t.name.toLowerCase().includes(q)) : crmTagsList.value;
  return [...list].sort((a, b) => rankTag(a, selected) - rankTag(b, selected) || a.order - b.order);
});

const filteredZaloTags = computed<SidebarTag[]>(() => {
  const q = tagSearch.value.trim().toLowerCase();
  const selected = new Set(props.filters.state.tagsZalo as string[]);
  const list = q ? zaloTagsList.value.filter((t) => cleanTagName(t.name).toLowerCase().includes(q)) : zaloTagsList.value;
  return [...list].sort((a, b) => rankTag(a, selected) - rankTag(b, selected) || a.order - b.order);
});

const AUTO_TAGS: Array<{ key: AutoTagKey; icon: string; label: string; tip: string }> = [
  { key: 'active', icon: '🔥', label: 'Hoạt động', tip: 'KH vừa nhắn tin trong 24h qua — đang tương tác tích cực.' },
  { key: 'ready', icon: '💯', label: 'Sẵn sàng chốt', tip: 'Điểm tiềm năng ≥ 80 — nên đẩy báo giá/booking ngay.' },
  { key: 'stuck', icon: '⏰', label: 'Đình trệ', tip: 'KH kẹt một trạng thái quá lâu — cần rà soát lý do.' },
  { key: 'cold', icon: '🧊', label: 'Nguội', tip: 'KH im lặng 15–60 ngày — cần hâm nóng lại.' },
];

const SCORE_TIERS: Array<{ key: NonNullable<ScoreTier>; label: string; min: number; max: number; tip: string }> = [
  { key: 'cold', label: 'Lạnh', min: 0, max: 30, tip: 'Điểm 0–30: KH ít tương tác, mới hoặc nguội.' },
  { key: 'warm', label: 'Ấm', min: 31, max: 60, tip: 'Điểm 31–60: KH có quan tâm, đang nuôi dưỡng.' },
  { key: 'hot', label: 'Nóng', min: 61, max: 85, tip: 'Điểm 61–85: KH quan tâm cao, nên ưu tiên chăm.' },
  { key: 'champion', label: 'Xuất sắc', min: 86, max: 100, tip: 'Điểm 86–100: KH tiềm năng nhất, sẵn sàng chốt.' },
];

interface StatusDef { id: string; name: string; color: string | null; isTerminal: boolean }
const orgStatuses = ref<StatusDef[]>([]);
async function loadStatuses() {
  try {
    const { data } = await api.get('/settings/statuses');
    orgStatuses.value = data.statuses || [];
    const map: Record<string, string> = {};
    for (const s of orgStatuses.value) map[s.id] = s.name;
    props.filters.stageNameMap.value = map;
  } catch { /* silent */ }
}

const STUCK_DURATIONS: NonNullable<StuckDuration>[] = ['>3d', '>7d', '>14d', '>30d'];
const LAST_MESSAGE_OPTIONS: Array<{ key: NonNullable<LastMessageWithin>; label: string }> = [
  { key: '24h', label: '24h' },
  { key: '7d', label: '7d' },
  { key: '30d', label: '30d' },
  { key: '>30d', label: '>30d' },
  { key: 'custom', label: 'Tuỳ chỉnh' },
];

const ENGAGEMENT_PATTERNS: Array<{ key: EngagementPatternKey; icon: string; label: string; tip: string }> = [
  { key: 'hot', icon: '🔥', label: 'Đang nóng lên', tip: 'KH nhắn tin nhiều dần lên gần đây.' },
  { key: 'champion', icon: '💎', label: 'Xuất sắc', tip: 'KH tương tác đều và cao suốt nhiều tuần.' },
  { key: 'stable', icon: '📈', label: 'Ổn định', tip: 'KH giữ mức tương tác đều.' },
  { key: 'cooling', icon: '⚠', label: 'Đang nguội', tip: 'KH nhắn ít dần đi — cần follow-up.' },
  { key: 'cold', icon: '😴', label: 'Lạnh', tip: 'KH gần như im lặng.' },
];

const MESSAGE_REPLY_STATES: Array<{
  key: NonNullable<MessageReplyState>;
  icon: unknown;
  label: string;
  tip: string;
  countKey: 'msgUnanswered' | 'msgBotNoSale' | 'msgSaleReplied';
}> = [
  { key: 'unanswered', icon: MailQuestionIcon, label: 'Chưa trả lời', countKey: 'msgUnanswered',
    tip: 'Khách nhắn cuối, chưa có sale lẫn bot trả lời — cần xử lý ngay.' },
  { key: 'bot_no_sale', icon: BotIcon, label: 'Bot trả lời (No Sale)', countKey: 'msgBotNoSale',
    tip: 'Khách nhắn xong chỉ có bot trả lời, chưa sale nào vào — dễ bị bỏ sót.' },
  { key: 'sale_replied', icon: MailCheckIcon, label: 'Sale đã trả lời', countKey: 'msgSaleReplied',
    tip: 'Đã có sale thật trả lời sau lượt khách nhắn cuối.' },
];

const TIPS = {
  tag: 'Lọc KH theo nhãn CRM, nhãn Zalo hoặc auto-tag.',
  score: 'Lọc theo điểm tiềm năng, trạng thái KH và thời gian đình trệ.',
  time: 'Lọc theo thời điểm nhắn tin gần nhất và cờ chờ phản hồi.',
  event: 'Lọc KH có sự kiện sắp tới: sinh nhật, lịch hẹn, hẹn quá hạn.',
  sale: 'Lọc theo nhân viên sale phụ trách KH.',
  saleMe: 'Chỉ hiện KH do tôi phụ trách.',
  saleAll: 'Hiện KH của tất cả sale (dành cho quản lý).',
  saleNone: 'Hiện KH chưa giao cho sale nào.',
  engagement: 'Lọc theo xu hướng tương tác của KH qua nhiều tuần.',
  message: 'Lọc theo ai trả lời tin nhắn cuối: chưa ai / chỉ bot / sale đã vào.',
  leadScore: 'Điểm hệ thống chấm mức độ tiềm năng của KH (0–100).',
  stage: 'Trạng thái KH trong quy trình bán hàng của tổ chức.',
  stuckDuration: 'Thời gian KH kẹt ở một trạng thái.',
  lastMessage: 'Lọc theo lần nhắn tin gần nhất.',
  customerWaiting: 'KH đã nhắn nhưng sale chưa trả lời.',
  saleWaiting: 'Sale đã nhắn và đang chờ KH trả lời.',
  birthday: 'KH có sinh nhật trong 7 ngày tới.',
  apptSoon: 'KH có lịch hẹn trong 24 giờ tới.',
  apptOverdue: 'KH có lịch hẹn quá hạn.',
};

const tagActiveCount = computed(() =>
  props.filters.state.tagsCrm.length +
  props.filters.state.tagsZalo.length +
  props.filters.state.autoTags.length,
);
const scoreActiveCount = computed(() => {
  let n = 0;
  if (props.filters.state.scoreTier !== null) n++;
  if (props.filters.state.scoreMin !== null || props.filters.state.scoreMax !== null) n++;
  n += props.filters.state.stages.length;
  if (props.filters.state.stuckDuration !== null) n++;
  return n;
});
const timeActiveCount = computed(() => {
  let n = 0;
  if (props.filters.state.lastMessageWithin !== null) n++;
  if (props.filters.state.customerWaitingReply) n++;
  if (props.filters.state.saleWaitingReply) n++;
  return n;
});
const eventActiveCount = computed(() => {
  let n = 0;
  if (props.filters.state.birthdayWithin7d) n++;
  if (props.filters.state.appointmentWithin24h) n++;
  if (props.filters.state.appointmentOverdue) n++;
  return n;
});
const saleActiveCount = computed(() => (props.filters.state.saleAssigneeId !== null ? 1 : 0));
const engagementActiveCount = computed(() => props.filters.state.engagementPatterns.length);
const messageActiveCount = computed(() => (props.filters.state.messageReplyState !== null ? 1 : 0));

function selectMessageReplyState(key: NonNullable<MessageReplyState>) {
  props.filters.state.messageReplyState =
    props.filters.state.messageReplyState === key ? null : key;
  props.filters.activePresetId.value = null;
}
function toggleEngagementPattern(key: EngagementPatternKey) {
  const arr = props.filters.state.engagementPatterns as EngagementPatternKey[];
  const idx = arr.indexOf(key);
  if (idx >= 0) arr.splice(idx, 1); else arr.push(key);
  props.filters.activePresetId.value = null;
}
function toggleEngagementSection() {
  toggleSection('engagement');
}

const scoreFillStyle = computed(() => {
  const min = props.filters.state.scoreMin ?? 0;
  const max = props.filters.state.scoreMax ?? 100;
  return { left: `${min}%`, right: `${100 - max}%` };
});
function onScoreMinChange(v: number) {
  if (Number.isNaN(v)) return;
  const clamped = Math.max(0, Math.min(100, v));
  props.filters.state.scoreMin = clamped;
  if (props.filters.state.scoreMax !== null && clamped > props.filters.state.scoreMax) {
    props.filters.state.scoreMax = clamped;
  }
  props.filters.state.scoreTier = null;
  props.filters.activePresetId.value = null;
}
function onScoreMaxChange(v: number) {
  if (Number.isNaN(v)) return;
  const clamped = Math.max(0, Math.min(100, v));
  props.filters.state.scoreMax = clamped;
  if (props.filters.state.scoreMin !== null && clamped < props.filters.state.scoreMin) {
    props.filters.state.scoreMin = clamped;
  }
  props.filters.state.scoreTier = null;
  props.filters.activePresetId.value = null;
}
function onSelectScoreTier(tier: NonNullable<ScoreTier>) {
  if (props.filters.state.scoreTier === tier) {
    props.filters.state.scoreTier = null;
    props.filters.state.scoreMin = null;
    props.filters.state.scoreMax = null;
  } else {
    const def = SCORE_TIERS.find((t) => t.key === tier)!;
    props.filters.state.scoreTier = tier;
    props.filters.state.scoreMin = def.min;
    props.filters.state.scoreMax = def.max;
  }
  props.filters.activePresetId.value = null;
}

function toggleCrmTag(name: string) {
  const arr = props.filters.state.tagsCrm as string[];
  const idx = arr.indexOf(name);
  if (idx >= 0) arr.splice(idx, 1); else arr.push(name);
  props.filters.activePresetId.value = null;
}
function toggleZaloTag(name: string) {
  const arr = props.filters.state.tagsZalo as string[];
  const idx = arr.indexOf(name);
  if (idx >= 0) arr.splice(idx, 1); else arr.push(name);
  props.filters.activePresetId.value = null;
}
function toggleAutoTag(key: AutoTagKey) {
  const arr = props.filters.state.autoTags as AutoTagKey[];
  const idx = arr.indexOf(key);
  if (idx >= 0) arr.splice(idx, 1); else arr.push(key);
  props.filters.activePresetId.value = null;
}
function toggleStage(statusId: string) {
  const arr = props.filters.state.stages as string[];
  const idx = arr.indexOf(statusId);
  if (idx >= 0) arr.splice(idx, 1); else arr.push(statusId);
  props.filters.activePresetId.value = null;
}
function toggleLastMessage(key: NonNullable<LastMessageWithin>) {
  props.filters.state.lastMessageWithin =
    props.filters.state.lastMessageWithin === key ? null : key;
  props.filters.activePresetId.value = null;
}

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #4fb0e0, #1786be)',
  'linear-gradient(135deg, #FBBF24, #EF4444)',
  'linear-gradient(135deg, #34D399, #10B981)',
  'linear-gradient(135deg, #F472B6, #EC4899)',
  'linear-gradient(135deg, #60A5FA, #2563EB)',
];
function initials(name: string | null): string {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0][0]?.toUpperCase() || '?';
  return (parts[0][0] + (parts[parts.length - 1][0] || '')).toUpperCase();
}
function avatarStyle(member: AccountFolder['members'][number], idx: number) {
  if (member.avatarUrl) return { backgroundImage: `url(${member.avatarUrl})`, backgroundSize: 'cover' };
  return { background: AVATAR_GRADIENTS[idx % AVATAR_GRADIENTS.length] };
}

async function onCreatePreset() {
  const name = window.prompt('Tên bộ lọc:');
  if (!name?.trim()) return;
  const emoji = window.prompt('Emoji (tuỳ chọn, vd ⭐ 🔥 🥶):') || '⭐';
  await props.filters.createPreset({ name: name.trim(), emoji });
}

const isGroupTab = computed(() => props.filters.state.activeTab === 'group');
const eventCounts = ref({
  birthday: 0, appointmentSoon: 0, appointmentOverdue: 0,
  msgUnanswered: 0, msgBotNoSale: 0, msgSaleReplied: 0,
});
async function loadEventCounts() {
  try {
    const params: Record<string, string> = {};
    if (props.filters.state.folderId) params.folderId = props.filters.state.folderId;
    if (props.currentAccountId) params.accountId = props.currentAccountId;
    switch (props.filters.state.activeTab) {
      case 'personal': params.threadType = 'user'; break;
      case 'group':    params.threadType = 'group'; break;
      case 'main':     params.tab = 'main'; break;
      case 'other':    params.tab = 'other'; break;
    }
    const { data } = await api.get('/conversations/event-counts', { params });
    eventCounts.value = {
      birthday: data.birthday ?? 0,
      appointmentSoon: data.appointmentSoon ?? 0,
      appointmentOverdue: data.appointmentOverdue ?? 0,
      msgUnanswered: data.msgUnanswered ?? 0,
      msgBotNoSale: data.msgBotNoSale ?? 0,
      msgSaleReplied: data.msgSaleReplied ?? 0,
    };
  } catch { /* silent */ }
}

const resultCount = computed(() => props.resultCount ?? '—');

onMounted(async () => {
  await Promise.all([
    props.filters.fetchFolders(),
    props.filters.fetchPresets(),
    loadSidebarTags(),
    loadStatuses(),
    loadEventCounts(),
  ]);
});

watch(
  () => [props.filters.state.folderId, props.currentAccountId, props.filters.state.activeTab],
  () => { loadSidebarTags(); loadEventCounts(); },
);
</script>

<style scoped>
.filter-panel {
  --fp-accent: var(--pilot-accent, var(--brand, #1786be));
  --fp-accent-soft: var(--pilot-accent-soft, var(--brand-soft, #e4f1f8));
  --fp-accent-softer: var(--pilot-accent-softer, var(--brand-softer, #f2f8fc));
  --fp-accent-deep: var(--pilot-accent-deep, var(--brand-700, #0b5880));
  --fp-border: var(--pilot-border, var(--line, #e7eaf0));
  --fp-border-2: var(--pilot-border-subtle, var(--line-2, #eef1f6));
  --fp-surface: var(--pilot-surface, var(--surface, #ffffff));
  --fp-surface-2: var(--pilot-surface-muted, var(--surface-2, #f7f9fc));
  --fp-surface-3: var(--pilot-surface-hover, var(--surface-3, #f1f4f9));
  --fp-ink: var(--pilot-ink, var(--ink, #141a24));
  --fp-muted: var(--pilot-muted, var(--ink-3, #6b7488));
  --fp-subtle: var(--pilot-subtle, var(--ink-4, #97a0b3));

  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--fp-surface);
  color: var(--fp-ink);
  font-size: 13px;
  line-height: 1.4;
  overflow: hidden;
}

/* Header */
.fp-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 46px;
  padding: 0 14px;
  border-bottom: 1px solid var(--fp-border);
  flex-shrink: 0;
}
.fp-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.fp-title-ic { color: var(--fp-accent); flex-shrink: 0; }
.fp-title {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -0.015em;
}
.fp-count-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--fp-accent);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
}
.fp-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.fp-reset-link {
  border: 0;
  background: transparent;
  color: var(--fp-accent);
  font-size: 12px;
  font-weight: 600;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
  font-family: inherit;
}
.fp-reset-link:hover { background: var(--fp-accent-softer); }
.fp-close-btn {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--fp-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.fp-close-btn:hover { background: var(--fp-surface-3); color: var(--fp-ink); }

/* Context (Scope + Lead Pool + Presets) */
.fp-context {
  padding: 10px 14px;
  background: var(--fp-surface-2);
  border-bottom: 1px solid var(--fp-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}
.fp-scope-btn {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 7px 10px;
  background: var(--fp-surface);
  border: 1px solid var(--fp-border);
  border-radius: 9px;
  cursor: pointer;
  text-align: left;
  font-family: inherit;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.fp-scope-btn:hover {
  border-color: var(--fp-accent);
  box-shadow: 0 1px 3px rgba(20, 26, 36, 0.05);
}
.fp-thumb { width: 26px; height: 26px; position: relative; flex-shrink: 0; }
.fp-thumb .av {
  position: absolute;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  border: 2px solid var(--fp-surface);
  color: white;
  font-size: 7.5px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}
.fp-thumb .av-0 { top: 0; left: 0; }
.fp-thumb .av-1 { bottom: 0; right: 0; }
.fp-thumb .single {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  color: white;
  font-size: 10px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}
.fp-thumb .single.all-thumb {
  background: linear-gradient(135deg, var(--fp-accent), var(--fp-accent-deep));
}
.fp-scope-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.fp-scope-name {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--fp-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fp-scope-sub {
  font-size: 11px;
  color: var(--fp-muted);
  display: flex;
  align-items: center;
  gap: 4px;
}
.fp-scope-sub .nk-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; }
.fp-scope-sub .nk-on { background: #12b76a; }
.fp-scope-sub .nk-off { background: #f04438; }
.fp-scope-sub .nk-gap { color: #cbd5e1; }
.fp-scope-change {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--fp-accent);
  flex-shrink: 0;
}

.saved-bar {
  display: flex;
  align-items: center;
  gap: 5px;
  overflow-x: auto;
  scrollbar-width: none;
}
.saved-bar::-webkit-scrollbar { display: none; }
.saved-label { color: var(--fp-subtle); display: inline-flex; align-items: center; flex-shrink: 0; }
.saved-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  font-size: 11px;
  font-weight: 550;
  background: var(--fp-surface);
  border: 1px solid var(--fp-border);
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
  color: var(--fp-ink);
  font-family: inherit;
}
.saved-chip.active { background: var(--fp-accent); border-color: var(--fp-accent); color: #fff; }
.saved-chip.add { border-style: dashed; color: var(--fp-accent); background: transparent; }

/* Body */
.fp-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.section {
  border-bottom: 1px solid var(--fp-border-2);
}
.section:last-child { border-bottom: none; }
.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  width: 100%;
  border: 0;
  background: transparent;
  cursor: pointer;
  text-align: left;
  font-family: inherit;
}
.section-header:hover { background: var(--fp-surface-2); }
.section-header .left {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 650;
  color: var(--fp-ink);
}
.section-header .sec-ic { color: var(--fp-muted); }
.section-header .right { display: flex; align-items: center; gap: 6px; }
.count-badge {
  background: var(--fp-accent);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
}
.chevron { color: var(--fp-subtle); display: inline-flex; transition: transform 0.15s ease; }
.section.collapsed .chevron { transform: rotate(-90deg); }
.section-body { padding: 0 14px 12px; }
.section.collapsed .section-body { display: none; }

.subsection-label {
  font-size: 10.5px;
  font-weight: 650;
  color: var(--fp-muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 7px 0 4px;
}
.sub-selected { color: var(--fp-accent); text-transform: none; font-weight: 600; }

.tag-search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  background: var(--fp-surface-2);
  border: 1px solid var(--fp-border);
  border-radius: 7px;
  margin-bottom: 6px;
}
.tag-search:focus-within { background: var(--fp-surface); border-color: var(--fp-accent); }
.tag-search .ic { color: var(--fp-subtle); flex-shrink: 0; }
.tag-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  font-size: 12px;
  color: var(--fp-ink);
  font-family: inherit;
}
.tag-search-clear { border: 0; background: transparent; color: var(--fp-subtle); cursor: pointer; display: inline-flex; }
.tag-empty { padding: 8px 0; text-align: center; font-size: 12px; color: var(--fp-muted); }

.tag-pill-row { display: flex; flex-wrap: wrap; gap: 5px; padding: 3px 0; }
.tag-pill-row.scroll { max-height: 120px; overflow-y: auto; }
.tag-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  font-size: 11.5px;
  font-weight: 500;
  background: var(--fp-surface);
  border: 1px solid var(--fp-border);
  border-radius: 999px;
  cursor: pointer;
  color: var(--fp-ink);
  font-family: inherit;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag-pill:hover { border-color: var(--fp-accent); }
.tag-pill.selected { background: var(--fp-accent); border-color: var(--fp-accent); color: #fff; font-weight: 600; }
.tag-pill .zalo-dot { width: 6px; height: 6px; border-radius: 50%; background: #0068ff; flex-shrink: 0; }
.tag-pill.selected .zalo-dot { background: #fff; }

.sale-grid { display: flex; flex-wrap: wrap; gap: 6px; }
.radio-bar { display: flex; flex-wrap: wrap; gap: 5px; }
.radio-pill {
  height: 26px;
  padding: 0 10px;
  font-size: 11.5px;
  font-weight: 550;
  font-family: inherit;
  background: var(--fp-surface);
  border: 1px solid var(--fp-border);
  border-radius: 999px;
  cursor: pointer;
  color: var(--fp-muted);
}
.radio-pill.active { background: var(--fp-accent); border-color: var(--fp-accent); color: #fff; }
.radio-pill:hover:not(.active) { border-color: var(--fp-accent); color: var(--fp-ink); }

.event-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 10px;
  cursor: pointer;
  border-radius: 8px;
  font-size: 12.5px;
  background: var(--fp-surface-2);
  margin-top: 5px;
  border: 1px solid transparent;
}
.event-row:first-child { margin-top: 0; }
.event-row:hover { border-color: var(--fp-border); }
.event-row.checked { background: var(--fp-accent-soft); border-color: color-mix(in srgb, var(--fp-accent) 30%, transparent); }
.event-row .left { display: flex; align-items: center; gap: 8px; }
.event-row .left .icon { display: inline-flex; color: var(--fp-muted); }
.event-row.checked .left .icon,
.event-row.checked .left .lbl { color: var(--fp-accent-deep); font-weight: 600; }
.event-row .right-count {
  font-size: 11px;
  font-weight: 700;
  color: #fff;
  background: #f04438;
  padding: 1px 7px;
  border-radius: 999px;
}
.event-row .right-count.amber { background: #f5a524; }

.score-wrap { padding: 4px 0; }
.score-row { display: flex; align-items: center; gap: 8px; }
.score-input {
  width: 46px;
  height: 26px;
  font-size: 11.5px;
  text-align: center;
  border: 1px solid var(--fp-border);
  border-radius: 6px;
  font-family: inherit;
  color: var(--fp-ink);
}
.score-track { flex: 1; height: 4px; background: var(--fp-surface-3); border-radius: 2px; position: relative; }
.score-fill { position: absolute; top: 0; bottom: 0; background: var(--fp-accent); border-radius: 2px; }
.score-tiers { display: flex; gap: 5px; margin-top: 7px; }
.score-tier-btn {
  flex: 1;
  height: 26px;
  font-size: 11px;
  font-family: inherit;
  border: 1px solid var(--fp-border);
  background: var(--fp-surface);
  border-radius: 6px;
  cursor: pointer;
  color: var(--fp-muted);
  font-weight: 550;
}
.score-tier-btn.active { background: var(--fp-accent); border-color: var(--fp-accent); color: #fff; }

.stage-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.stage-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  font-size: 11.5px;
  font-weight: 550;
  background: var(--fp-surface);
  border: 1px solid var(--fp-border);
  border-radius: 999px;
  cursor: pointer;
  color: var(--fp-ink);
  font-family: inherit;
}
.stage-chip.selected { background: var(--fp-accent-soft); border-color: var(--fp-accent); color: var(--fp-accent-deep); }
.stage-chip .st-dot { width: 7px; height: 7px; border-radius: 50%; }

.check-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 4px;
  cursor: pointer;
  border-radius: 6px;
  font-size: 12.5px;
}
.check-row:hover { background: var(--fp-surface-2); }
.check-row .left { display: flex; align-items: center; gap: 8px; }
.check-row .checkbox {
  width: 15px;
  height: 15px;
  border: 1.5px solid #cbd5e1;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--fp-surface);
}
.check-row.checked .checkbox { background: var(--fp-accent); border-color: var(--fp-accent); }
.check-row.checked .checkbox::after { content: '✓'; color: #fff; font-size: 10px; font-weight: 700; }
.check-row.checked .label { color: var(--fp-accent-deep); font-weight: 600; }

/* Sticky Footer */
.fp-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--fp-border);
  background: var(--fp-surface);
  flex-shrink: 0;
}
.fp-result-text { font-size: 12px; color: var(--fp-muted); }
.fp-result-text strong { color: var(--fp-ink); font-weight: 700; }
.fp-footer-actions { display: flex; align-items: center; gap: 6px; }
.fp-btn-ghost {
  height: 30px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--fp-border);
  background: var(--fp-surface);
  color: var(--fp-ink);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
}
.fp-btn-ghost:hover { background: var(--fp-surface-3); }
.fp-btn-primary {
  height: 30px;
  padding: 0 14px;
  border-radius: 7px;
  border: 0;
  background: var(--fp-accent);
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
}
.fp-btn-primary:hover { background: var(--pilot-accent-hover, #0f6fa0); }
</style>
