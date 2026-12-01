<!--
  SdkLimitsDialog.vue — 2026-06-06 (Anh chốt).
  Cài đặt TRẦN an toàn SDK Zalo: tab "Mặc định hệ thống" (org default, áp mọi nick) +
  tab "Theo nick" (ghi đè riêng, ưu tiên hơn mặc định). Mọi automation/trigger/sequence/
  broadcast load trần từ đây. API: GET/PUT /api/v1/zalo-accounts/sdk-limits...
-->
<template>
  <div :class="embedded ? 'sdk-embed' : 'sdk-overlay'" @click.self="!embedded && $emit('close')">
    <div class="sdk-sheet">
      <div class="sh-head">
        <div class="ic">🛡️</div>
        <div>
          <h2>Cài đặt trần an toàn SDK Zalo</h2>
          <div class="sub">Giới hạn số lượt mỗi loại thao tác / nick / ngày để tránh Zalo khoá nick</div>
        </div>
        <button v-if="!embedded" class="x" @click="$emit('close')">✕</button>
      </div>

      <div class="scope">
        <div class="tab" :class="{ on: tab === 'org' }" @click="tab = 'org'">🌐 Mặc định hệ thống</div>
        <div class="tab" :class="{ on: tab === 'nick' }" @click="tab = 'nick'">
          📱 Theo nick<span v-if="overrideNickCount > 0" class="badge">{{ overrideNickCount }} nick ghi đè</span>
        </div>
      </div>

      <div v-if="loading" class="body"><div class="muted">Đang tải...</div></div>

      <!-- TAB ORG DEFAULT -->
      <div v-else-if="tab === 'org'" class="body">
        <div class="info">ℹ️ <div><b>Trần mặc định</b> áp cho TẤT CẢ nick. Nick nào cần khác thì sang tab "Theo nick" ghi đè riêng — <b>ưu tiên giá trị của nick, không có thì dùng mặc định này</b>. Mọi chiến dịch (Mục tiêu, Luồng kịch bản, Gửi hàng loạt) đều tuân theo trần này.</div></div>
        <div class="colhead"><div></div><div class="h">Trần / ngày</div><div class="h">Burst</div></div>
        <div v-for="g in GROUPS" :key="g.title" class="grp">
          <div class="grp-h">{{ g.title }}</div>
          <div v-for="cat in g.cats" :key="cat" class="lim">
            <div class="meta"><div class="nm">{{ CAT_LABEL[cat].nm }}</div><div class="ds">{{ cat }} · {{ CAT_LABEL[cat].ds }}</div></div>
            <div class="inp"><input type="number" min="0" v-model.number="orgForm[cat].daily"><span class="u">/ngày</span></div>
            <div class="inp"><input type="number" min="0" v-model.number="orgForm[cat].burst"><span class="u">/lần</span></div>
          </div>
        </div>
      </div>

      <!-- TAB NICK OVERRIDE -->
      <div v-else class="body">
        <div class="ovr-bar">⚙️ Chỉnh trần riêng cho nick:
          <select v-model="selectedNickId" @change="loadNickForm">
            <option v-for="n in nicks" :key="n.id" :value="n.id">{{ n.displayName || n.id.slice(0,8) }}</option>
          </select>
        </div>
        <div class="info amber">💡 Ô có giá trị = <b>ghi đè</b> (ưu tiên hơn mặc định). Để trống = theo mặc định hệ thống. Xoá ô để bỏ ghi đè.</div>
        <div class="colhead"><div></div><div class="h">Trần / ngày</div><div class="h">Nguồn</div></div>
        <div v-for="g in GROUPS" :key="g.title" class="grp">
          <div class="grp-h">{{ g.title }}</div>
          <div v-for="cat in g.cats" :key="cat" class="lim">
            <div class="meta"><div class="nm">{{ CAT_LABEL[cat].nm }}</div><div class="ds">{{ cat }}</div></div>
            <div class="inp">
              <input type="number" min="0" v-model.number="nickForm[cat]"
                     :placeholder="`mặc định ${orgForm[cat]?.daily ?? '—'}`"
                     :class="{ ovr: nickForm[cat] != null && nickForm[cat] !== '' }">
              <span class="u">/ngày</span>
            </div>
            <div>
              <span v-if="nickForm[cat] != null && nickForm[cat] !== ''" class="badge-ovr">GHI ĐÈ ✎</span>
              <span v-else class="badge-def">THEO MẶC ĐỊNH</span>
            </div>
          </div>
        </div>
      </div>

      <div class="foot">
        <span v-if="saveStatus === 'saved'" class="toast ok">✓ Đã lưu</span>
        <span v-else-if="saveStatus === 'error'" class="toast err">⚠ {{ saveError }}</span>
        <span v-else class="hint">💾 Lưu xong áp dụng ngay cho mọi chiến dịch đang chạy.</span>
        <span class="spacer"></span>
        <button v-if="tab === 'nick'" class="btn" :disabled="saving" @click="clearNickOverrides">Xoá hết ghi đè nick này</button>
        <button class="btn btn-primary" :disabled="saving" @click="save">{{ saving ? 'Đang lưu...' : (tab === 'org' ? 'Lưu trần hệ thống' : 'Lưu trần cho nick') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { api } from '@/api/index';

// embedded = render thành panel trong trang Cài đặt (không overlay/dim, không nút ✕). 2026-06-18.
const props = defineProps<{ nicks: Array<{ id: string; displayName: string | null }>; embedded?: boolean }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved'): void }>();

type Cat = 'message' | 'reaction' | 'chat_action' | 'group_admin' | 'group_read' | 'friend_action' | 'friend_lookup' | 'contact_sync' | 'friend_read' | 'profile' | 'query';
const CAT_LABEL: Record<string, { nm: string; ds: string }> = {
  friend_action: { nm: 'Gửi lời mời kết bạn', ds: 'gửi/thu hồi lời mời' },
  // 2026-06-06 (Anh chốt) — tách findUser + đồng bộ danh bạ riêng.
  friend_lookup: { nm: 'Tìm SĐT → UID', ds: 'findUser — tìm khách cho chiến dịch' },
  contact_sync: { nm: 'Đồng bộ danh bạ', ds: 'getAllFriends — tải bạn bè từ Zalo (chạy nền)' },
  friend_read: { nm: 'Đọc khác (lời mời/gợi ý)', ds: 'online, recommendations, sent-requests' },
  message: { nm: 'Gửi tin nhắn', ds: 'tin sale + bot gửi đi' },
  reaction: { nm: 'Thả cảm xúc', ds: 'tim, like, hoa...' },
  chat_action: { nm: 'Thao tác hội thoại', ds: 'đọc, gõ, ghim...' },
  query: { nm: 'Xem thông tin', ds: 'getUserInfo — read-only' },
  profile: { nm: 'Cập nhật hồ sơ nick', ds: 'avatar, tên...' },
  group_read: { nm: 'Đọc nhóm', ds: 'thành viên, tin nhóm' },
  group_admin: { nm: 'Quản trị nhóm', ds: 'thêm/xoá thành viên' },
};
const GROUPS = [
  { title: '🤝 Kết bạn & tìm khách', cats: ['friend_action', 'friend_lookup', 'contact_sync', 'friend_read'] as Cat[] },
  { title: '💌 Tin nhắn & tương tác', cats: ['message', 'reaction', 'chat_action'] as Cat[] },
  { title: '🔍 Đọc thông tin', cats: ['query', 'profile'] as Cat[] },
  { title: '👥 Nhóm Zalo', cats: ['group_read', 'group_admin'] as Cat[] },
];

const tab = ref<'org' | 'nick'>('org');
const loading = ref(true);
const saving = ref(false);
const saveStatus = ref<'' | 'saved' | 'error'>('');
const saveError = ref('');

const orgForm = ref<Record<string, { daily: number; burst: number; burstWindowMs: number }>>({});
const nickOverridesRaw = ref<Record<string, Record<string, { daily: number; burst: number; burstWindowMs: number }>>>({});
const selectedNickId = ref<string>('');
const nickForm = ref<Record<string, number | '' | null>>({});

const overrideNickCount = computed(() => Object.keys(nickOverridesRaw.value).length);

async function fetchAll() {
  loading.value = true;
  try {
    const { data } = await api.get('/zalo-accounts/sdk-limits');
    orgForm.value = data.orgDefault ?? {};
    nickOverridesRaw.value = data.nickOverrides ?? {};
    if (props.nicks.length) { selectedNickId.value = props.nicks[0].id; loadNickForm(); }
  } finally { loading.value = false; }
}

function loadNickForm() {
  const ovr = nickOverridesRaw.value[selectedNickId.value] ?? {};
  const f: Record<string, number | '' | null> = {};
  for (const g of GROUPS) for (const cat of g.cats) f[cat] = ovr[cat]?.daily ?? '';
  nickForm.value = f;
}

async function save() {
  saving.value = true; saveStatus.value = '';
  try {
    if (tab.value === 'org') {
      const limits: Record<string, { daily: number; burst: number }> = {};
      for (const g of GROUPS) for (const cat of g.cats) {
        const v = orgForm.value[cat]; if (v) limits[cat] = { daily: v.daily, burst: v.burst };
      }
      await api.put('/zalo-accounts/sdk-limits/org', { limits });
    } else {
      const limits: Record<string, { daily: number; burst: number } | null> = {};
      for (const g of GROUPS) for (const cat of g.cats) {
        const val = nickForm.value[cat];
        if (val === '' || val == null) limits[cat] = null; // xoá override
        else limits[cat] = { daily: Number(val), burst: orgForm.value[cat]?.burst ?? 10 };
      }
      await api.put(`/zalo-accounts/${selectedNickId.value}/sdk-limits`, { limits });
    }
    saveStatus.value = 'saved';
    await fetchAll();
    emit('saved');
    setTimeout(() => (saveStatus.value = ''), 2500);
  } catch (err: unknown) {
    saveStatus.value = 'error';
    const e = err as { response?: { data?: { error?: string; hint?: string } } };
    saveError.value = e.response?.data?.hint || e.response?.data?.error || 'Lưu thất bại';
  } finally { saving.value = false; }
}

async function clearNickOverrides() {
  if (!selectedNickId.value) return;
  saving.value = true;
  try {
    await api.delete(`/zalo-accounts/${selectedNickId.value}/sdk-limits`);
    await fetchAll(); emit('saved');
    saveStatus.value = 'saved'; setTimeout(() => (saveStatus.value = ''), 2500);
  } catch { saveStatus.value = 'error'; saveError.value = 'Xoá thất bại'; }
  finally { saving.value = false; }
}

onMounted(fetchAll);
</script>

<style scoped>
.sdk-overlay { position: fixed; inset: 0; background: rgba(15,23,42,.48); display: flex; align-items: center; justify-content: center; z-index: 60; padding: 16px; backdrop-filter: blur(2px); }
.sdk-sheet { width: 760px; max-width: 100%; max-height: 90vh; background: var(--surface, #fff); color: var(--ink, #141a24); border: 1px solid var(--line, #e5e7eb); border-radius: var(--ui-r-modal, 14px); display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 12px 40px rgba(0,0,0,.22); }
/* embedded (trong trang Cài đặt): bỏ overlay/dim, panel theo dòng, không clamp chiều cao modal. */
.sdk-embed { width: 100%; }
.sdk-embed .sdk-sheet { width: 100%; max-width: 880px; max-height: none; box-shadow: none; border: 1px solid var(--line, #e5e7eb); }
.sh-head { display: flex; align-items: flex-start; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--line, #e5e7eb); }
.sh-head .ic { width: 38px; height: 38px; border-radius: 9px; background: var(--brand-soft, #eff6ff); color: var(--brand, #1385bd); display: flex; align-items: center; justify-content: center; font-size: 18px; }
.sh-head h2 { font-size: 16px; font-weight: 700; color: var(--ink, #141a24); margin: 0; }
.sh-head .sub { font-size: 12px; color: var(--ink-3, #4b5563); margin-top: 2px; }
.sh-head .x { margin-left: auto; border: none; background: var(--surface-3, #f3f4f6); border-radius: var(--ui-r-ctrl, 8px); width: 30px; height: 30px; cursor: pointer; font-size: 15px; color: var(--ink-2, #4b5563); }
.sh-head .x:hover { color: var(--ink, #141a24); }
.scope { display: flex; padding: 0 18px; border-bottom: 1px solid var(--line, #e5e7eb); background: var(--surface-2, #fafbfc); }
.scope .tab { padding: 11px 16px; font-size: 13px; font-weight: 600; color: var(--ink-3, #6b7488); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
.scope .tab.on { color: var(--brand, #1385bd); border-bottom-color: var(--brand, #1385bd); }
.scope .tab .badge { font-size: 10px; background: var(--brand-soft, #eff6ff); color: var(--brand, #1385bd); border-radius: 10px; padding: 1px 7px; margin-left: 5px; font-weight: 700; }
.body { padding: 16px 18px; overflow-y: auto; }
.muted { color: var(--ink-4, #9ca3af); padding: 30px; text-align: center; }
.info { background: var(--brand-soft, #eff6ff); border: 1px solid rgba(23, 134, 190, 0.3); border-radius: var(--ui-r-ctrl, 8px); padding: 10px 12px; font-size: 12px; color: var(--brand-700, #1e40af); margin-bottom: 14px; display: flex; gap: 8px; }
.info.amber { background: var(--warning-soft, #fffbeb); border-color: rgba(245, 165, 36, 0.35); color: #92400e; }
.colhead { display: grid; grid-template-columns: 1fr 130px 130px; gap: 10px; margin-bottom: 6px; }
.colhead .h { font-size: 10px; color: var(--ink-4, #9ca3af); text-transform: uppercase; font-weight: 700; text-align: center; }
.grp { margin-bottom: 16px; }
.grp-h { font-size: 11px; font-weight: 700; color: var(--ink-4, #9ca3af); text-transform: uppercase; letter-spacing: .03em; margin-bottom: 8px; }
.lim { display: grid; grid-template-columns: 1fr 130px 130px; gap: 10px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--line-2, #eef0f3); }
.lim:last-child { border-bottom: none; }
.lim .meta .nm { font-weight: 600; font-size: 13px; color: var(--ink, #141a24); }
.lim .meta .ds { font-size: 11px; color: var(--ink-3, #9ca3af); margin-top: 1px; }
.inp { display: flex; align-items: center; gap: 6px; justify-content: center; }
.inp input { width: 80px; border: 1px solid var(--line, #d1d5db); background: var(--surface, #fff); color: var(--ink, #141a24); border-radius: var(--ui-r-ctrl, 8px); height: var(--ui-h-sm, 30px); padding: 0 9px; font-size: 13px; font-weight: 600; text-align: right; }
.inp input:focus { outline: none; border-color: var(--brand, #1385bd); box-shadow: 0 0 0 3px var(--brand-soft, rgba(23,134,190,.12)); }
.inp input.ovr { border-color: var(--warning, #d97706); background: var(--warning-soft, #fffbeb); }
.inp .u { font-size: 11px; color: var(--ink-4, #9ca3af); }
.ovr-bar { display: flex; align-items: center; gap: 10px; background: var(--warning-soft, #fffbeb); border: 1px solid rgba(245, 165, 36, 0.35); border-radius: var(--ui-r-ctrl, 8px); padding: 9px 12px; margin-bottom: 12px; font-size: 12px; color: #92400e; }
.ovr-bar select { margin-left: auto; border: 1px solid var(--line, #fcd34d); border-radius: var(--ui-r-ctrl, 8px); height: var(--ui-h-sm, 30px); padding: 0 9px; font-size: 12px; background: var(--surface, #fff); color: var(--ink, #141a24); }
.badge-ovr { font-size: 9.5px; font-weight: 700; background: var(--warning-soft, #fffbeb); color: #d97706; border-radius: 4px; padding: 1px 6px; }
.badge-def { font-size: 9.5px; font-weight: 700; background: var(--surface-3, #f3f4f6); color: var(--ink-3, #9ca3af); border-radius: 4px; padding: 1px 6px; }
.foot { display: flex; align-items: center; gap: 10px; padding: 13px 18px; border-top: 1px solid var(--line, #e5e7eb); background: var(--surface-2, #fafbfc); }
.foot .spacer { flex: 1; }
.foot .hint { font-size: 11px; color: var(--ink-4, #9ca3af); }
.toast { font-size: 12.5px; font-weight: 600; }
.toast.ok { color: var(--success, #16a34a); } .toast.err { color: var(--error, #dc2626); }
.btn { border: 1px solid var(--line, #d1d5db); background: var(--surface, #fff); border-radius: var(--ui-r-ctrl, 8px); height: var(--ui-h-ctrl, 34px); padding: 0 15px; font-size: 13px; font-weight: 600; cursor: pointer; color: var(--ink-2, #4b5563); font-family: inherit; }
.btn-primary { background: var(--brand, #1385bd); color: #fff; border-color: var(--brand, #1385bd); }
.btn-primary:hover:not(:disabled) { background: var(--brand-600, #0f6fa0); }
.btn:disabled { opacity: .6; cursor: default; }
:global([data-theme="dark"]) .info { color: #93c5fd; }
:global([data-theme="dark"]) .info.amber,
:global([data-theme="dark"]) .ovr-bar,
:global([data-theme="dark"]) .badge-ovr { color: #fcd34d; }
@media (max-width: 767px) {
  .colhead, .lim { grid-template-columns: 1fr 90px 90px; }
}
</style>
