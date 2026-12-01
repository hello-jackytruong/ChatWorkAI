<template>
  <Teleport to="body">
    <div v-if="modelValue" class="ldp-bg" @click.self="close">
      <div class="ldp-panel" :class="{ 'ldp-loading': loading }">
        <!-- Header -->
        <header class="ldp-head">
          <div class="ldp-head-top">
            <div class="ldp-avatar" :style="{ background: avatarGradient }">{{ initials }}</div>
            <div class="ldp-head-info">
              <div class="ldp-name">{{ data?.entry.nameRaw || 'Khách hàng' }}</div>
              <div v-if="fbProfileName" class="ldp-fbname" title="Tên thật trên Facebook (lấy từ hội thoại)">
                <span class="ldp-fb-ico">f</span> {{ fbProfileName }}
              </div>
              <div v-if="data?.entry.phoneLocal || data?.entry.phoneE164" class="ldp-phone">
                <span class="ldp-phone-num">{{ formatPhone(data.entry.phoneLocal || data.entry.phoneE164 || '') }}</span>
                <button class="ldp-phone-btn" title="Sao chép số" @click="copyPhone">⧉</button>
                <a class="ldp-phone-btn call" :href="`tel:${data.entry.phoneE164 || data.entry.phoneLocal}`" title="Gọi">📞</a>
              </div>
              <div v-if="customEmail" class="ldp-contact">📧 {{ customEmail }}</div>
              <div class="ldp-badges">
                <span v-if="isFresh" class="ldp-badge fresh">Vừa mới · {{ relativeTime(data!.entry.createdAt) }}</span>
                <span v-else class="ldp-badge time">{{ relativeTime(data?.entry.createdAt ?? '') }}</span>
                <span v-if="data?.entry.hasZalo === true" class="ldp-badge zalo">💬 Có Zalo</span>
                <span v-else-if="data?.entry.hasZalo === false" class="ldp-badge no-zalo">🚫 Không Zalo</span>
                <span v-else class="ldp-badge pending">⏳ Đang quét</span>
                <span v-if="sourcePlatform" :class="['ldp-badge', 'source', sourcePlatformClass]">{{ sourcePlatformLabel }}</span>
              </div>
            </div>
            <button class="ldp-x" @click="close">✕</button>
          </div>

          <div class="ldp-actions">
            <button class="ldp-btn-primary" :disabled="data?.entry.hasZalo !== true" @click="openZaloChat">💬 Mở chat Zalo</button>
            <a class="ldp-btn-ghost" :class="{ disabled: !canCall }" :href="canCall ? `tel:${data?.entry.phoneE164 || data?.entry.phoneLocal}` : undefined">📞 Gọi</a>
            <button class="ldp-btn-ghost" @click="openNote">📝 Note</button>
            <button class="ldp-btn-ghost disabled" disabled title="Sắp có">↪ Chuyển tệp</button>
          </div>
          <!-- Nút Tìm Zalo riêng cho lead (chỉ khi chưa có Zalo) -->
          <div v-if="data?.entry.hasZalo !== true" class="ldp-findzalo-row">
            <button ref="findZaloBtnRef" class="ldp-btn-findzalo" :disabled="finding" @click="onFindZaloClick">
              <span v-if="finding">⏳ Đang tìm Zalo...</span>
              <span v-else>🔍 Tìm Zalo cho khách này</span>
            </button>
          </div>
        </header>

        <!-- Body -->
        <div class="ldp-body">
          <div v-if="loading" class="ldp-loading-msg">⏳ Đang tải chi tiết...</div>
          <div v-else-if="error" class="ldp-err">{{ error }}</div>

          <template v-else-if="data">
            <!-- Section 1: Custom fields (câu hỏi khách trả lời) -->
            <section v-if="hasCustomFields || inboxUrl" class="ldp-section">
              <div class="ldp-section-head">
                <span class="ldp-icon">📝</span>
                <span class="ldp-section-title">Câu hỏi form ({{ customFieldsList.length }} câu)</span>
              </div>
              <div v-if="hasCustomFields" class="ldp-custom-card">
                <div v-for="(item, idx) in customFieldsList" :key="idx" class="ldp-custom-row" :class="{ last: idx === customFieldsList.length - 1 }">
                  <div class="ldp-custom-key">{{ item.key }}</div>
                  <div class="ldp-custom-val">{{ item.value }}</div>
                </div>
              </div>
              <a v-if="inboxUrl" :href="inboxUrl" target="_blank" class="ldp-inbox-link">
                💬 Mở hội thoại Facebook của khách ↗
              </a>
            </section>

            <!-- Section 2: Source attribution (FB/TikTok/Google/Zalo Ads) -->
            <section v-if="hasSourceMeta" class="ldp-section">
              <div class="ldp-section-head">
                <span class="ldp-icon">{{ sourcePlatformIcon }}</span>
                <span class="ldp-section-title">Nguồn lead ({{ sourcePlatformLabel }} payload)</span>
              </div>
              <div class="ldp-source-card">
                <SourceMetaRow v-if="meta.campaignName || meta.campaignId" icon="🎯" label="Chiến dịch" :name="meta.campaignName" :id="meta.campaignId" :extra-pill="data.list.integrationKey ? '#' + data.list.integrationKey : null" />
                <SourceMetaRow v-if="meta.adsetName || meta.adsetId" icon="📊" label="Nhóm quảng cáo" :name="meta.adsetName" :id="meta.adsetId" />
                <SourceMetaRow v-if="meta.adName || meta.adId" icon="🖼" label="Quảng cáo" :name="meta.adName" :id="meta.adId" />
                <SourceMetaRow v-if="meta.formName || meta.formId" icon="📄" label="Form" :name="meta.formName" :id="meta.formId" :extra="customFieldsList.length > 0 ? `${customFieldsList.length} câu hỏi` : null" />
                <SourceMetaRow v-if="meta.pageId" icon="📘" label="Trang FB" :id="meta.pageId" />
                <SourceMetaRow icon="🔑" label="Mã lead" :id="meta.externalLeadId" :extra="'Mã duy nhất · chống trùng'" />
                <SourceMetaRow v-if="submittedAtVN" icon="🕑" label="Phát sinh" :name="submittedAtVN" extra="giờ Việt Nam" />
                <SourceMetaRow v-if="platformLabel" icon="📱" label="Nền tảng" :name="platformLabel" />
              </div>

              <!-- Mini stats từ campaign -->
              <div v-if="data.campaignStats" class="ldp-stats-grid">
                <div class="ldp-stat-mini">
                  <div class="ldp-stat-label">Campaign này</div>
                  <div class="ldp-stat-val">{{ data.campaignStats.totalLeads }} lead</div>
                  <div class="ldp-stat-sub" style="color:#16A34A">+{{ data.campaignStats.leadsLast1h }} / 1h</div>
                </div>
                <div class="ldp-stat-mini">
                  <div class="ldp-stat-label">Hôm nay</div>
                  <div class="ldp-stat-val">{{ data.campaignStats.leadsLast24h }} lead</div>
                  <div class="ldp-stat-sub">24h gần nhất</div>
                </div>
                <div class="ldp-stat-mini">
                  <div class="ldp-stat-label">Tệp này</div>
                  <div class="ldp-stat-val">{{ data.list.name.slice(0, 18) }}{{ data.list.name.length > 18 ? '…' : '' }}</div>
                  <div class="ldp-stat-sub">Routed via #KEY</div>
                </div>
              </div>
            </section>

            <!-- Section 3: Timeline & kỹ thuật -->
            <section v-if="hasTimeline" class="ldp-section">
              <div class="ldp-section-head">
                <span class="ldp-icon">⏱</span>
                <span class="ldp-section-title">Timeline & Kỹ thuật</span>
              </div>
              <div class="ldp-timeline">
                <div v-for="step in timelineSteps" :key="step.name" class="ldp-time-row">
                  <span class="ldp-time-check" :class="step.ok ? 'ok' : 'pending'">{{ step.ok ? '✓' : '⏳' }}</span>
                  <span class="ldp-time-label">{{ step.label }}</span>
                  <span class="ldp-time-val">{{ step.value }}</span>
                  <span v-if="step.delta" :class="['ldp-time-delta', step.deltaSlow ? 'slow' : '']">{{ step.delta }}</span>
                </div>
                <div v-if="timelineTotal" class="ldp-time-total">
                  <span>Tổng end-to-end:</span>
                  <span :style="{ color: timelineTotal > 5000 ? '#DC2626' : '#16A34A' }">{{ formatMs(timelineTotal) }}</span>
                </div>
              </div>
            </section>

            <!-- Section 4: Raw payload JSON (collapsible) -->
            <section v-if="data.webhookLog" class="ldp-section">
              <details>
                <summary class="ldp-section-head" style="cursor:pointer;list-style:none">
                  <span class="ldp-icon">🔧</span>
                  <span class="ldp-section-title">Raw payload JSON (debug)</span>
                  <span style="margin-left:auto;font-size:10.5px;color:#9CA3AF">click để xem</span>
                </summary>
                <pre class="ldp-raw">{{ formatJson(data.webhookLog.rawBody) }}</pre>
                <div class="ldp-raw-actions">
                  <button class="ldp-btn-ghost" @click="copyJson">📋 Copy JSON</button>
                  <button class="ldp-btn-ghost" :disabled="!canReplay">🔄 Replay webhook</button>
                </div>
              </details>
            </section>

            <!-- Section 5: CRM internal -->
            <section class="ldp-section">
              <div class="ldp-section-head">
                <span class="ldp-icon">🏢</span>
                <span class="ldp-section-title">CRM nội bộ</span>
              </div>
              <div class="ldp-internal-card">
                <div class="ldp-int-row">
                  <span class="ldp-int-key">Sale gán</span>
                  <span class="ldp-int-val">
                    <span class="ldp-pool-pill">Chưa gán — pool công khai</span>
                  </span>
                </div>
                <div class="ldp-int-row">
                  <span class="ldp-int-key">Trạng thái</span>
                  <span class="ldp-int-val"><span class="ldp-status">{{ statusVN }}</span></span>
                </div>
                <div class="ldp-int-row">
                  <span class="ldp-int-key">Tên Zalo</span>
                  <span class="ldp-int-val">{{ data.entry.zaloName || '—' }}</span>
                </div>
                <div class="ldp-int-row">
                  <span class="ldp-int-key">UID Zalo</span>
                  <span class="ldp-int-val ldp-mono">{{ data.entry.zaloUid || '—' }}</span>
                </div>
                <div v-if="data.entry.enrichedAt" class="ldp-int-row">
                  <span class="ldp-int-key">Đã quét Zalo</span>
                  <span class="ldp-int-val">{{ relativeTime(data.entry.enrichedAt) }}</span>
                </div>
                <div class="ldp-int-row">
                  <span class="ldp-int-key">Contact CRM</span>
                  <span class="ldp-int-val">
                    <a v-if="data.entry.contactId" :href="`/contacts/${data.entry.contactId}`" target="_blank" class="ldp-link">
                      Mở hồ sơ →
                    </a>
                    <span v-else style="color:#9CA3AF;font-style:italic">Chưa tạo Contact</span>
                  </span>
                </div>
              </div>
            </section>
          </template>
        </div>
      </div>

      <!-- Popup chọn nick để tìm Zalo (theo phân quyền) -->
      <NickPickerPopup
        v-model="showNickPicker"
        :accounts="nickAccounts"
        :trigger-el="findZaloBtnRef"
        title="Chọn nick để tìm Zalo cho khách này"
        :busy="finding"
        @pick="onNickPicked"
      />

      <!-- Modal ghi chú -->
      <div v-if="showNote" class="ldp-note-bg" @click.self="showNote = false">
        <div class="ldp-note-modal crm-dialog-scroll">
          <div class="ldp-note-head">📝 Ghi chú khách hàng</div>
          <textarea v-model="noteDraft" class="ldp-note-area" rows="4" placeholder="Nhập ghi chú về khách này..."></textarea>
          <div class="ldp-note-foot">
            <button class="ldp-btn-ghost" @click="showNote = false">Hủy</button>
            <button class="ldp-btn-primary" :disabled="savingNote" @click="saveNote">{{ savingNote ? 'Đang lưu...' : 'Lưu' }}</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '@/api';
import { useToast } from '@/composables/use-toast';
import { formatInOrgTz } from '@/composables/use-org-timezone';
import SourceMetaRow from './SourceMetaRow.vue';
import NickPickerPopup, { type NickPickerAccount } from '@/components/zalo-accounts/NickPickerPopup.vue';

const props = defineProps<{
  modelValue: boolean;
  entryId: string | null;
  listId?: string | null;
  nickAccounts?: NickPickerAccount[];
}>();
const emit = defineEmits<{ 'update:modelValue': [v: boolean]; 'entry-updated': [] }>();

const toast = useToast();
const router = useRouter();
const nickAccounts = computed(() => props.nickAccounts ?? []);

// ───── Tìm Zalo + action state ─────
const showNickPicker = ref(false);
const finding = ref(false);
const findZaloBtnRef = ref<HTMLElement | null>(null);
const showNote = ref(false);
const noteDraft = ref('');
const savingNote = ref(false);

const canCall = computed(() => !!(data.value?.entry.phoneE164 || data.value?.entry.phoneLocal));

function onFindZaloClick() {
  if (!data.value?.entry.phoneValid) {
    toast.error('SĐT chưa hợp lệ, sửa số trước khi tìm Zalo');
    return;
  }
  showNickPicker.value = true;
}

async function onNickPicked(nick: NickPickerAccount) {
  if (!props.listId || !data.value) return;
  finding.value = true;
  try {
    const { data: res } = await api.post<{ found: boolean; zaloName?: string; detail?: string; userFriendly?: string }>(
      `/customer-lists/${props.listId}/entries/${data.value.entry.id}/find-zalo`,
      { zaloAccountId: nick.id },
    );
    if (res.found) {
      toast.success(`Đã tìm thấy Zalo: ${res.zaloName || 'KH'}`);
      showNickPicker.value = false;
      await refetchDetail();   // cập nhật panel
      emit('entry-updated');   // cập nhật bảng list
    } else {
      toast.warning(res.detail || 'SĐT này không có Zalo');
      showNickPicker.value = false;
      await refetchDetail();
      emit('entry-updated');
    }
  } catch (e: unknown) {
    const err = e as { response?: { data?: { userFriendly?: string; detail?: string } } };
    toast.warning(err.response?.data?.userFriendly || err.response?.data?.detail || 'Không tìm được Zalo');
  } finally {
    finding.value = false;
  }
}

// Mở chat Zalo → sang trang Chat, mở ô soạn tin điền sẵn SĐT (anh chốt)
function openZaloChat() {
  if (data.value?.entry.hasZalo !== true) return;
  const phone = data.value.entry.phoneLocal || data.value.entry.phoneE164 || '';
  router.push({ path: '/chat', query: { compose: phone } });
}

function openNote() {
  noteDraft.value = data.value?.entry.personalNote ?? '';
  showNote.value = true;
}
async function saveNote() {
  if (!props.listId || !data.value) return;
  savingNote.value = true;
  try {
    await api.patch(`/customer-lists/${props.listId}/entries/${data.value.entry.id}`, { personalNote: noteDraft.value });
    toast.success('Đã lưu ghi chú');
    showNote.value = false;
    await refetchDetail();
    emit('entry-updated');
  } catch {
    toast.error('Lưu ghi chú thất bại');
  } finally {
    savingNote.value = false;
  }
}

async function refetchDetail() {
  if (!props.entryId) return;
  try {
    const res = await api.get<LeadDetailData>(`/customer-list-entries/${props.entryId}/lead-detail`);
    data.value = res.data;
  } catch { /* giữ data cũ */ }
  await nextTick();
}

interface LeadDetailData {
  entry: {
    id: string; rowIndex: number;
    phoneRaw: string; nameRaw: string | null;
    phoneE164: string | null; phoneLocal: string | null; phoneValid: boolean;
    personalNote: string | null;
    customFields: Record<string, unknown>;
    sourceMeta: Record<string, unknown>;
    status: string;
    hasZalo: boolean | null;
    zaloUid: string | null; zaloName: string | null;
    contactId: string | null;
    createdAt: string;
    enrichedAt: string | null;
  };
  list: { id: string; name: string; iconEmoji: string | null; sourceType: string; integrationKey: string | null; shareableToPool: boolean };
  webhookLog: {
    id: string; source: string; status: string; attempts: number;
    processingSteps: Record<string, number>;
    errorMessage: string | null;
    createdAt: string; processedAt: string | null;
    rawBody: unknown;
  } | null;
  campaignStats: { totalLeads: number; leadsLast1h: number; leadsLast24h: number } | null;
}

const loading = ref(false);
const error = ref<string | null>(null);
const data = ref<LeadDetailData | null>(null);

watch(() => [props.modelValue, props.entryId] as const, async ([open, id]) => {
  if (!open || !id) {
    data.value = null;
    error.value = null;
    return;
  }
  loading.value = true;
  error.value = null;
  try {
    const res = await api.get<LeadDetailData>(`/customer-list-entries/${id}/lead-detail`);
    data.value = res.data;
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error?: string } }; message?: string };
    error.value = err.response?.data?.error || err.message || 'Không tải được chi tiết lead';
  } finally {
    loading.value = false;
  }
}, { immediate: true });

function close() { emit('update:modelValue', false); }

// ───── Derived ─────
const meta = computed(() => (data.value?.entry.sourceMeta ?? {}) as Record<string, string | undefined>);

const sourcePlatform = computed(() => meta.value.source ?? data.value?.webhookLog?.source ?? null);
const sourcePlatformLabel = computed(() => {
  const s = sourcePlatform.value;
  if (s === 'fb-leadads') return 'Facebook Lead Ads';
  if (s === 'tiktok-leadgen') return 'TikTok Lead Gen';
  if (s === 'google-leadform') return 'Google Lead Form';
  if (s === 'zalo-ads') return 'Zalo Ads';
  if (data.value?.list.sourceType === 'paste') return 'Paste';
  if (data.value?.list.sourceType === 'excel') return 'Excel';
  if (data.value?.list.sourceType === 'csv') return 'CSV';
  return s || 'Manual';
});
const sourcePlatformClass = computed(() => {
  const s = sourcePlatform.value;
  if (s === 'fb-leadads') return 'fb';
  if (s === 'tiktok-leadgen') return 'tiktok';
  if (s === 'google-leadform') return 'google';
  if (s === 'zalo-ads') return 'zalo';
  return 'manual';
});
const sourcePlatformIcon = computed(() => {
  const s = sourcePlatform.value;
  if (s === 'fb-leadads') return '📘';
  if (s === 'tiktok-leadgen') return '🎵';
  if (s === 'google-leadform') return '🔍';
  if (s === 'zalo-ads') return '💙';
  return '📋';
});

// Field kỹ thuật Facebook tự gắn (không phải câu hỏi khách trả lời) → tách riêng.
function isTechnicalField(key: string): boolean {
  const k = key.toLowerCase();
  return k === 'inbox_url' || k.endsWith('_url') || k === 'lead_id' || k === 'platform' || k.startsWith('utm_');
}
const customFieldsList = computed(() => {
  const cf = data.value?.entry.customFields ?? {};
  return Object.entries(cf)
    .filter(([key]) => !isTechnicalField(key))
    .map(([key, value]) => ({ key, value: String(value ?? '—') }));
});
const hasCustomFields = computed(() => customFieldsList.value.length > 0);
// Link inbox Facebook (tách khỏi câu hỏi, hiện thành nút riêng)
const inboxUrl = computed(() => {
  const cf = (data.value?.entry.customFields ?? {}) as Record<string, unknown>;
  return cf.inbox_url ? String(cf.inbox_url) : '';
});
const customEmail = computed(() => {
  const cf = (data.value?.entry.customFields ?? {}) as Record<string, unknown>;
  return cf.email ? String(cf.email) : '';
});

const hasSourceMeta = computed(() => Object.keys(meta.value).length > 0);

// Tên thật trên Facebook (≠ tên khách tự điền form). Lấy từ inbox lúc pull.
const fbProfileName = computed(() => {
  const n = (meta.value as Record<string, unknown>).fbProfileName;
  return n ? String(n) : '';
});

// Ngày giờ khách điền form (Facebook submittedAt) → giờ VN dễ đọc "25/05/2026 lúc 14:31"
const submittedAtVN = computed(() => {
  const raw = meta.value.submittedAt;
  if (!raw) return '';
  const ms = typeof raw === 'number' ? raw : Number(raw);
  if (!ms || Number.isNaN(ms)) return '';
  const d = new Date(ms);
  const date = d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Ho_Chi_Minh' });
  const time = d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });
  return `${date} lúc ${time}`;
});

// Nền tảng + tự nhiên/quảng cáo (platform: fb/ig, isOrganic)
const platformLabel = computed(() => {
  const p = meta.value.platform;
  if (!p) return '';
  const base = p === 'fb' ? 'Facebook' : p === 'ig' ? 'Instagram' : String(p);
  const organic = (meta.value as Record<string, unknown>).isOrganic;
  return organic === true ? `${base} (tự nhiên)` : `${base} (quảng cáo)`;
});

const initials = computed(() => {
  const name = data.value?.entry.nameRaw || '?';
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
});

const avatarGradient = computed(() => {
  const name = data.value?.entry.nameRaw ?? '?';
  const hash = name.split('').reduce((s, c) => s + c.charCodeAt(0), 0);
  const palettes = [
    ['#4f46e5', '#8b5cf6'], ['#f59e0b', '#dc2626'], ['#10b981', '#0ea5e9'],
    ['#ec4899', '#a855f7'], ['#0ea5e9', '#22d3ee'], ['#84cc16', '#22c55e'],
  ];
  const p = palettes[hash % palettes.length];
  return `linear-gradient(135deg, ${p[0]}, ${p[1]})`;
});

const isFresh = computed(() => {
  if (!data.value?.entry.createdAt) return false;
  return Date.now() - new Date(data.value.entry.createdAt).getTime() < 60_000;
});

const statusVN = computed(() => {
  const s = data.value?.entry.status;
  if (s === 'validated') return '✓ Hợp lệ — đang chờ Zalo lookup';
  if (s === 'enriched') return '✓ Đã quét Zalo';
  if (s === 'invalid') return '⚠ Sai format';
  if (s === 'pending') return '⏳ Đang xử lý';
  if (s === 'dup_in_list') return '↺ Trùng trong tệp';
  if (s === 'dup_cross_list') return '↔ Trùng tệp khác';
  if (s === 'dup_with_crm') return '⚷ Trùng Contact CRM';
  return s || '—';
});

// ───── Timeline ─────
const hasTimeline = computed(() => {
  if (!data.value?.webhookLog) return false;
  return Object.keys(data.value.webhookLog.processingSteps ?? {}).length > 0;
});

interface TimelineStep { name: string; label: string; ok: boolean; value: string; delta: string; deltaSlow: boolean; }

const timelineSteps = computed<TimelineStep[]>(() => {
  if (!data.value?.webhookLog) return [];
  const log = data.value.webhookLog;
  const steps: Array<{ key: keyof typeof log.processingSteps; label: string }> = [
    { key: 'parseMs', label: 'Parse webhook payload' },
    { key: 'graphApiMs', label: 'Graph API ad + lead fetch' },
    { key: 'routeMs', label: 'Route → list theo #KEY' },
    { key: 'dbInsertMs', label: 'Insert entry CRM' },
  ];
  const ps = log.processingSteps as Record<string, number>;
  const result: TimelineStep[] = [];
  result.push({
    name: 'received',
    label: 'Webhook nhận',
    ok: true,
    value: formatHm(log.createdAt),
    delta: 't=0',
    deltaSlow: false,
  });
  for (const s of steps) {
    const ms = ps[s.key as string];
    if (ms === undefined) continue;
    result.push({
      name: String(s.key),
      label: s.label,
      ok: true,
      value: `+${ms}ms`,
      delta: ms > 500 ? `+${ms}ms ⚠` : '',
      deltaSlow: ms > 500,
    });
  }
  if (log.processedAt) {
    result.push({
      name: 'processed',
      label: 'Entry đã insert',
      ok: true,
      value: formatHm(log.processedAt),
      delta: '',
      deltaSlow: false,
    });
  }
  return result;
});

const timelineTotal = computed(() => {
  if (!data.value?.webhookLog) return null;
  const ps = data.value.webhookLog.processingSteps as Record<string, number>;
  return ps.totalMs ?? null;
});

const canReplay = computed(() => data.value?.webhookLog?.status === 'failed');

// ───── Helpers ─────
function formatPhone(p: string): string {
  if (!p) return '';
  // Dạng local 0xxx xxx xxx (VN, dễ đọc cho sale)
  if (p.startsWith('0')) return p.replace(/^(\d{4})(\d{3})(\d+)$/, '$1 $2 $3');
  // Dạng quốc tế +84 908 123 456
  return p.replace(/^(\+\d{2})(\d{3})(\d{3})(\d+)$/, '$1 $2 $3 $4');
}
function relativeTime(iso: string): string {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s} giây trước`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} phút trước`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} giờ trước`;
  return formatInOrgTz(iso);
}
function formatHm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}
function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s (${ms.toLocaleString('vi-VN')}ms)`;
}
function formatJson(v: unknown): string {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

async function copyJson() {
  if (!data.value?.webhookLog) return;
  try {
    await navigator.clipboard.writeText(formatJson(data.value.webhookLog.rawBody));
    toast.success('Đã copy JSON');
  } catch {
    toast.error('Không copy được');
  }
}

async function copyPhone() {
  const p = data.value?.entry.phoneLocal || data.value?.entry.phoneE164;
  if (!p) return;
  try {
    await navigator.clipboard.writeText(p);
    toast.success('Đã sao chép số điện thoại');
  } catch {
    toast.error('Không sao chép được');
  }
}
</script>

<style scoped>
.ldp-bg {
  position: fixed; inset: 0;
  background: rgba(15, 23, 42, 0.45);
  z-index: 9999;
  display: flex; justify-content: flex-end;
  backdrop-filter: blur(2px);
  animation: ldp-fade 200ms ease;
}
@keyframes ldp-fade { from { opacity: 0; } to { opacity: 1; } }
.ldp-panel {
  width: 580px; max-width: 100vw;
  background: var(--surface, #fff);
  color: var(--ink, #0F172A);
  border-left: 1px solid var(--line, #E5E7EB);
  display: flex; flex-direction: column;
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.16);
  animation: ldp-slide 250ms ease;
  height: 100vh; overflow: hidden;
}
@keyframes ldp-slide {
  from { transform: translateX(40px); opacity: 0; }
  to { transform: translateX(0); opacity: 1; }
}

/* Header */
.ldp-head {
  padding: 18px 22px;
  border-bottom: 1px solid var(--line, #E5E7EB);
  background: var(--surface-2, #FAFBFD);
  flex-shrink: 0;
}
.ldp-head-top { display: flex; gap: 12px; align-items: flex-start; }
.ldp-avatar {
  width: 48px; height: 48px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  color: white; font-weight: 700; font-size: 16px;
  flex-shrink: 0;
}
.ldp-head-info { flex: 1; min-width: 0; }
.ldp-name { font-size: 17px; font-weight: 700; color: var(--ink, #0F172A); }
.ldp-fbname {
  display: inline-flex; align-items: center; gap: 5px;
  margin-top: 2px; font-size: 12.5px; font-weight: 600; color: #1877F2;
}
.ldp-fb-ico {
  width: 15px; height: 15px; border-radius: 3px; background: #1877F2; color: #fff;
  font-weight: 800; font-size: 11px; display: inline-flex; align-items: center; justify-content: center;
}
.ldp-phone {
  display: flex; align-items: center; gap: 8px; margin-top: 6px;
}
.ldp-phone-num {
  font-size: 18px; font-weight: 700; color: var(--ink, #0F172A);
  font-family: ui-monospace, monospace; letter-spacing: 0.3px;
}
.ldp-phone-btn {
  width: 28px; height: 28px; border-radius: var(--ui-r-ctrl, 8px);
  border: 1px solid var(--line, #D1D5DB); background: var(--surface, #fff); color: var(--ink-2, #475569);
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 13px; cursor: pointer; text-decoration: none;
}
.ldp-phone-btn:hover { background: var(--surface-3, #F3F4F6); }
.ldp-phone-btn.call { color: var(--success, #16A34A); border-color: rgba(18, 183, 106, 0.45); }
.ldp-contact {
  font-size: 12.5px; color: var(--ink-3, #6B7280); margin-top: 4px;
}
.ldp-badges {
  display: flex; gap: 6px; flex-wrap: wrap;
  margin-top: 8px;
}
.ldp-badge {
  font-size: 10px; padding: 2px 8px; border-radius: 999px;
  font-weight: 700; text-transform: uppercase;
}
.ldp-badge.fresh { background: #DCFCE7; color: #166534; }
.ldp-badge.time { background: var(--surface-3, #F3F4F6); color: var(--ink-3, #6B7280); }
.ldp-badge.zalo { background: #DCFCE7; color: #166534; }
.ldp-badge.no-zalo { background: #FEE2E2; color: #991B1B; }
.ldp-badge.pending { background: #FEF3C7; color: #92400E; }
.ldp-badge.source.fb { background: #DBEAFE; color: #1E40AF; }
.ldp-badge.source.tiktok { background: var(--surface-3, #F3F4F6); color: var(--ink, #111827); }
.ldp-badge.source.google { background: #FEF3C7; color: #92400E; }
.ldp-badge.source.zalo { background: #DBEAFE; color: #0066CC; }
.ldp-badge.source.manual { background: var(--brand-soft, #E0E7FF); color: var(--brand-700, #0c587f); }

.ldp-x {
  background: transparent; border: none;
  font-size: 20px; cursor: pointer; color: var(--ink-4, #9CA3AF);
  width: 30px; height: 30px; border-radius: var(--ui-r-ctrl, 8px);
  display: inline-flex; align-items: center; justify-content: center;
  align-self: flex-start;
}
.ldp-x:hover { background: var(--surface-3, #F3F4F6); color: var(--ink, #374151); }

.ldp-actions {
  display: flex; gap: 8px; margin-top: 14px; flex-wrap: wrap;
}
.ldp-btn-primary {
  flex: 1; background: var(--brand, #1385bd); color: white; border: none;
  border-radius: var(--ui-r-ctrl, 8px); height: var(--ui-h-ctrl, 34px); padding: 0 12px;
  font-size: 12.5px; font-weight: 600; cursor: pointer; font-family: inherit;
}
.ldp-btn-primary:hover:not(:disabled) { background: var(--brand-600, #0f6fa0); }
.ldp-btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
.ldp-btn-ghost {
  background: var(--surface, #fff); color: var(--ink-2, #374151);
  border: 1px solid var(--line, #D1D5DB); border-radius: var(--ui-r-ctrl, 8px);
  height: var(--ui-h-ctrl, 34px); padding: 0 10px; font-size: 12px; font-weight: 600; cursor: pointer;
  font-family: inherit; text-decoration: none; display: inline-flex; align-items: center; justify-content: center;
}
.ldp-btn-ghost:hover:not(:disabled):not(.disabled) { background: var(--surface-3, #F3F4F6); }
.ldp-btn-ghost:disabled, .ldp-btn-ghost.disabled { opacity: 0.45; cursor: not-allowed; pointer-events: none; }

/* Nút Tìm Zalo riêng */
.ldp-findzalo-row { margin-top: 8px; }
.ldp-btn-findzalo {
  width: 100%; height: var(--ui-h-ctrl, 34px); border-radius: var(--ui-r-ctrl, 8px);
  background: var(--success-soft, #ecfdf5); border: 1px solid rgba(18, 183, 106, 0.45);
  color: var(--success, #047857);
  font-size: 13px; font-weight: 700; cursor: pointer; font-family: inherit;
}
.ldp-btn-findzalo:hover:not(:disabled) { opacity: 0.9; }
.ldp-btn-findzalo:disabled { opacity: 0.6; cursor: wait; }

/* Modal note */
.ldp-note-bg {
  position: fixed; inset: 0; background: rgba(15,23,42,0.5);
  display: flex; align-items: center; justify-content: center; z-index: 10000;
  backdrop-filter: blur(2px);
}
.ldp-note-modal {
  background: var(--surface, #fff); color: var(--ink, #0F172A);
  border: 1px solid var(--line, #E5E7EB);
  border-radius: var(--ui-r-modal, 14px); width: 420px; max-width: calc(100vw - 32px);
  padding: 18px; box-shadow: 0 20px 40px rgba(0,0,0,0.24);
}
.ldp-note-head { font-size: 15px; font-weight: 700; margin-bottom: 12px; color: var(--ink, #0F172A); }
.ldp-note-area {
  width: 100%; border: 1px solid var(--line, #D1D5DB); border-radius: var(--ui-r-ctrl, 8px); padding: 10px;
  background: var(--surface-2, #fff); color: var(--ink, #0F172A);
  font-size: 13px; font-family: inherit; resize: vertical;
}
.ldp-note-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }

/* Body scroll area */
.ldp-body {
  flex: 1; overflow-y: auto;
  padding: 0;
}
.ldp-loading-msg { padding: 60px; text-align: center; color: var(--ink-3, #6B7280); }
.ldp-err {
  padding: 16px;
  background: var(--error-soft, #FEF2F2); color: var(--error, #991B1B);
  border: 1px solid rgba(240, 68, 56, 0.35);
  border-radius: var(--ui-r-ctrl, 8px); margin: 16px;
  font-size: 13px;
}

/* Sections */
.ldp-section {
  padding: 16px 22px;
  border-bottom: 1px solid var(--line-2, #F3F4F6);
}
.ldp-section:last-child { border-bottom: none; }
.ldp-section-head {
  display: flex; align-items: center; gap: 8px;
  margin-bottom: 10px;
}
.ldp-icon { font-size: 14px; }
.ldp-section-title {
  font-size: 12px; font-weight: 700; color: var(--ink, #0F172A);
  text-transform: uppercase; letter-spacing: 0.4px;
}

/* Custom fields */
.ldp-custom-card {
  background: var(--warning-soft, #FEF9C3);
  border: 1px solid rgba(245, 165, 36, 0.4);
  border-radius: var(--ui-r-ctrl, 8px);
  padding: 12px 14px;
}
.ldp-custom-row {
  display: flex; padding: 5px 0;
  border-bottom: 1px dashed rgba(245, 165, 36, 0.35);
}
.ldp-custom-row.last { border-bottom: none; }
.ldp-custom-key {
  width: 150px; font-size: 12px; color: var(--ink-3, #713F12);
}
.ldp-custom-val {
  flex: 1; font-size: 13px; font-weight: 700; color: var(--ink, #451A03);
}
.ldp-inbox-link {
  display: inline-flex; align-items: center; gap: 6px;
  margin-top: 8px; padding: 7px 12px;
  background: var(--brand-soft, #e7f0fe); color: var(--brand-700, #1877F2);
  border: 1px solid rgba(23, 134, 190, 0.35); border-radius: var(--ui-r-ctrl, 8px);
  font-size: 12.5px; font-weight: 600; text-decoration: none;
}
.ldp-inbox-link:hover { opacity: 0.9; }

/* Source meta */
.ldp-source-card {
  background: var(--brand-softer, #F0F9FF);
  border: 1px solid rgba(23, 134, 190, 0.3);
  border-radius: var(--ui-r-ctrl, 8px);
  padding: 12px 14px;
}

.ldp-stats-grid {
  margin-top: 10px;
  display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px;
}
.ldp-stat-mini {
  background: var(--surface-2, #FAFBFD); border: 1px solid var(--line, #E5E7EB);
  border-radius: var(--ui-r-ctrl, 8px); padding: 8px 10px;
}
.ldp-stat-label {
  font-size: 10px; color: var(--ink-3, #6B7280); font-weight: 600;
  text-transform: uppercase; letter-spacing: 0.4px;
}
.ldp-stat-val {
  font-size: 14px; font-weight: 700; color: var(--ink, #0F172A);
  margin-top: 3px;
}
.ldp-stat-sub { font-size: 10.5px; color: var(--ink-3, #6B7280); margin-top: 1px; }

/* Timeline */
.ldp-timeline {
  background: var(--surface-2, #FAFBFD); border: 1px solid var(--line, #E5E7EB);
  border-radius: var(--ui-r-ctrl, 8px); padding: 12px 14px;
  font-size: 11.5px;
}
.ldp-time-row {
  display: flex; gap: 10px; padding: 4px 0;
  align-items: center;
}
.ldp-time-check {
  width: 16px; text-align: center;
}
.ldp-time-check.ok { color: var(--success, #16A34A); }
.ldp-time-check.pending { color: var(--ink-4, #9CA3AF); }
.ldp-time-label { flex: 1; color: var(--ink-3, #6B7280); }
.ldp-time-val {
  color: var(--ink, #0F172A); font-weight: 600;
  font-family: monospace; min-width: 90px; text-align: right;
}
.ldp-time-delta {
  font-family: monospace; color: var(--ink-4, #9CA3AF);
  min-width: 70px; text-align: right;
}
.ldp-time-delta.slow { color: var(--warning, #EA580C); }
.ldp-time-total {
  border-top: 1px solid var(--line, #E5E7EB);
  margin-top: 6px; padding-top: 8px;
  display: flex; justify-content: space-between;
  font-weight: 700;
}

/* Raw payload */
.ldp-raw {
  background: #0F172A; color: #CBD5E1;
  border: 1px solid var(--line, #1E293B);
  padding: 12px 14px; border-radius: var(--ui-r-ctrl, 8px);
  font-size: 10.5px; line-height: 1.5;
  margin-top: 10px; overflow-x: auto;
  max-height: 240px;
  font-family: monospace;
}
.ldp-raw-actions { display: flex; gap: 6px; margin-top: 8px; }

/* CRM internal */
.ldp-internal-card {
  background: var(--surface-2, #FAFBFD); border: 1px solid var(--line, #E5E7EB);
  border-radius: var(--ui-r-ctrl, 8px); padding: 12px 14px;
  font-size: 12px;
}
.ldp-int-row {
  display: flex; padding: 4px 0;
  border-bottom: 1px dashed var(--line-2, #E5E7EB);
}
.ldp-int-row:last-child { border-bottom: none; }
.ldp-int-key { width: 140px; color: var(--ink-3, #6B7280); }
.ldp-int-val { flex: 1; color: var(--ink, #0F172A); }
.ldp-mono { font-family: monospace; font-size: 11.5px; }
.ldp-pool-pill {
  background: #DCFCE7; color: #166534;
  font-size: 11px; padding: 1px 7px; border-radius: 999px;
  font-weight: 600;
}
.ldp-status { font-weight: 600; color: var(--ink, #0F172A); }
.ldp-link {
  color: var(--brand, #1385bd); text-decoration: none; font-weight: 600;
}
.ldp-link:hover { text-decoration: underline; }

:global([data-theme="dark"]) .ldp-badge.fresh,
:global([data-theme="dark"]) .ldp-badge.zalo,
:global([data-theme="dark"]) .ldp-pool-pill,
:global([data-theme="dark"]) .ldp-btn-findzalo {
  background: rgba(34, 197, 94, 0.16); color: #86efac; border-color: rgba(74, 222, 128, 0.35);
}
:global([data-theme="dark"]) .ldp-badge.no-zalo,
:global([data-theme="dark"]) .ldp-err {
  background: rgba(248, 113, 113, 0.16); color: #fca5a5;
}
:global([data-theme="dark"]) .ldp-badge.pending,
:global([data-theme="dark"]) .ldp-badge.source.google,
:global([data-theme="dark"]) .ldp-custom-val {
  color: #fcd34d;
}
:global([data-theme="dark"]) .ldp-badge.pending,
:global([data-theme="dark"]) .ldp-badge.source.google {
  background: rgba(245, 165, 36, 0.18);
}
:global([data-theme="dark"]) .ldp-badge.source.fb,
:global([data-theme="dark"]) .ldp-badge.source.zalo {
  background: rgba(59, 130, 246, 0.18); color: #93c5fd;
}
@media (max-width: 767px) {
  .ldp-panel { width: 100vw; }
  .ldp-head, .ldp-section { padding: 14px 16px; }
  .ldp-stats-grid { grid-template-columns: 1fr; }
}
</style>
