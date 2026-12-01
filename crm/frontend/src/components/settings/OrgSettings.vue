<template>
  <div class="org-settings-layout">
    <PilotPageHeader title="Hồ sơ tổ chức">
      <template #actions>
          <v-btn
            v-if="authStore.isOwner && loadState === 'ready'"
            color="primary"
            :loading="saving"
            :disabled="!canSave"
            @click="handleSave"
          >
            Lưu thay đổi
          </v-btn>
          <p v-else-if="loadState === 'ready'" class="text-medium-emphasis text-body-2">
            Chỉ chủ sở hữu mới có thể chỉnh sửa thông tin tổ chức.
          </p>
      </template>
    </PilotPageHeader>
    <div class="org-form-col">
      <p v-if="loadState === 'loading'" role="status">Đang tải hồ sơ tổ chức…</p>
      <v-alert v-else-if="loadState === 'error'" type="error" variant="tonal">
        Chưa tải được hồ sơ tổ chức.
        <v-btn size="small" variant="text" @click="fetchOrg">Thử lại</v-btn>
      </v-alert>
      <template v-else>
        <nav class="org-switch" aria-label="Mục hồ sơ tổ chức">
          <button type="button" aria-controls="org-general" :aria-pressed="section === 'general'" @click="section = 'general'">Thông tin chung</button>
          <button type="button" aria-controls="org-branding" :aria-pressed="section === 'branding'" @click="section = 'branding'">Thương hiệu</button>
        </nav>
          <v-alert v-if="error" type="error" density="compact" class="mb-3">{{ error }}</v-alert>
          <v-alert v-if="saved" type="success" density="compact" class="mb-3">Đã lưu thành công</v-alert>

        <v-card v-show="section === 'general'" id="org-general" variant="outlined" class="org-section">
          <h2>Thông tin chung</h2>
          <v-text-field
            v-model="orgName"
            label="Tên tổ chức"
            :disabled="!authStore.isOwner || saving"
            variant="outlined"
            class="mb-3"
          />

          <v-select
            v-model="timezone"
            :items="TIMEZONE_OPTIONS"
            item-title="label"
            item-value="value"
            label="Múi giờ hệ thống"
            :disabled="!authStore.isOwner || saving"
            variant="outlined"
            class="mb-1"
            hint="Áp dụng cho lịch hẹn và thời gian hiển thị trong CRM."
            persistent-hint
          >
            <template #selection="{ item }">{{ item.label.split(' / ')[0] }}</template>
          </v-select>

          <p class="org-clock"><v-icon size="16">mdi-clock-outline</v-icon> Giờ địa phương <strong>{{ previewNow }}</strong></p>
        </v-card>
        <v-card v-show="section === 'branding'" id="org-branding" variant="outlined" class="org-section">
          <h2>Thương hiệu trang đăng nhập</h2>
          <p class="text-medium-emphasis text-body-2 mb-3">
            Logo, slogan, copyright và tên miền email hiển thị ngoài trang đăng nhập.
          </p>

          <!-- Logo: text field (path nội bộ /... hoặc https://) + chọn từ kho ảnh + preview -->
          <div class="org-logo mb-3">
            <v-avatar v-if="logoUrl" rounded="lg" size="48" color="surface-variant">
              <v-img :src="logoUrl" cover @error="logoBroken = true" />
            </v-avatar>
            <v-avatar v-else rounded="lg" size="48" color="surface-variant">
              <v-icon>mdi-image-outline</v-icon>
            </v-avatar>
            <v-text-field
              v-model="logoUrl"
              label="Logo (đường dẫn ảnh)"
              placeholder="/brand/hs-monogram.png hoặc https://..."
              :disabled="!authStore.isOwner || saving"
              variant="outlined"
              density="compact"
              hide-details
              class="org-logo-url"
            />
            <v-btn
              v-if="authStore.isOwner"
              variant="tonal"
              @click="openMediaPicker"
            >
              Chọn từ kho
            </v-btn>
          </div>
          <v-alert v-if="logoBroken && logoUrl" type="warning" density="compact" variant="tonal" class="mb-3">
            Không tải được ảnh logo — kiểm tra lại đường dẫn.
          </v-alert>

          <v-text-field
            v-model="slogan"
            label="Slogan"
            placeholder="Bền vững · Trường tồn"
            :disabled="!authStore.isOwner || saving"
            variant="outlined"
            class="mb-3"
            hide-details
          />
          <v-text-field
            v-model="copyright"
            label="Copyright"
            placeholder="© 2026 HS Holding"
            :disabled="!authStore.isOwner || saving"
            variant="outlined"
            class="mb-3"
            hide-details
          />
          <v-text-field
            v-model="emailDomain"
            label="Tên miền email"
            placeholder="tenmien.com"
            :disabled="!authStore.isOwner || saving"
            variant="outlined"
            class="mb-3"
            hint="Dùng gợi ý ô đăng nhập: user@<tên miền> hoặc 0901 234 567. Để trống nếu không cần."
            persistent-hint
          />

        </v-card>
      </template>
    </div>

    <!-- Khung "Xem trước trang đăng nhập" — đổi realtime theo form bên trái -->
    <div v-if="loadState === 'ready'" class="org-preview-col">
      <div class="text-subtitle-2 mb-2">Xem trước trang đăng nhập</div>
      <LoginPreview inert
        :logo-url="logoUrl"
        :name="orgName || 'HS Holding'"
        :slogan="slogan"
        :copyright="copyright"
        :email-placeholder="previewEmailPlaceholder"
      />
    </div>

    <!-- Media picker — chọn logo từ kho ảnh (GET /api/v1/media?kind=image) -->
    <v-dialog v-model="mediaDialog" aria-label="Chọn logo từ kho ảnh" max-width="720" @after-leave="mediaTrigger?.focus()">
      <v-card @keydown.esc.stop.prevent="mediaDialog = false">
        <v-card-title class="d-flex align-center">
          Chọn logo từ kho ảnh
          <v-spacer />
          <v-btn
            color="primary"
            variant="tonal"
            prepend-icon="mdi-upload"
            :loading="uploading"
            class="mr-2"
            @click="triggerUpload"
          >
            Tải ảnh lên
          </v-btn>
          <v-btn icon="mdi-close" aria-label="Đóng kho ảnh" variant="text" @click="mediaDialog = false" />
          <!-- input file ẩn — chọn ảnh từ máy để upload vào kho -->
          <input ref="fileInput" type="file" accept="image/*" hidden @change="onFileChange" />
        </v-card-title>
        <v-card-text>
          <v-alert v-if="mediaError" type="warning" variant="tonal" density="compact" class="mb-3">
            {{ mediaError }}
          </v-alert>
          <div v-if="mediaLoading || uploading" class="text-center py-8">
            <v-progress-circular indeterminate />
            <div class="text-medium-emphasis text-body-2 mt-2">
              {{ uploading ? 'Đang tải ảnh lên…' : 'Đang tải kho ảnh…' }}
            </div>
          </div>
          <div v-else-if="mediaItems.length === 0" class="text-medium-emphasis text-center py-8">
            Kho ảnh trống. Bấm <strong>Tải ảnh lên</strong> để thêm logo mới.
          </div>
          <div v-else class="media-grid">
            <v-card
              v-for="m in mediaItems"
              :key="m.id"
              variant="outlined"
              class="media-cell"
              @click="pickMedia(m)"
            >
              <v-img :src="m.thumbnailUrl || m.url || undefined" :alt="m.name" height="96" cover />
              <div class="media-name">{{ m.name }}</div>
            </v-card>
          </div>
        </v-card-text>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { api } from '@/api/index';
import { useAuthStore } from '@/stores/auth';
import { formatInOrgTz, refreshOrgTimezone } from '@/composables/use-org-timezone';
import PilotPageHeader from '@/components/ui/PilotPageHeader.vue';
import LoginPreview from '@/components/branding/LoginPreview.vue';

// SĐT mẫu cố định trong gợi ý ô đăng nhập (khớp với LoginView).
const SAMPLE_PHONE = '0901 234 567';

// Offset cố định, không tự DST. Việt Nam đặt đầu danh sách + chọn mặc định.
const TIMEZONE_OPTIONS = [
  { value: '+07:00', label: 'UTC+7 — Việt Nam / Bangkok / Jakarta (mặc định)' },
  { value: '+08:00', label: 'UTC+8 — Singapore / Hong Kong / Bắc Kinh / Manila' },
  { value: '+09:00', label: 'UTC+9 — Tokyo / Seoul' },
  { value: '+05:30', label: 'UTC+5:30 — Ấn Độ' },
  { value: '+10:00', label: 'UTC+10 — Sydney' },
  { value: '+00:00', label: 'UTC±0 — London / Lisbon' },
  { value: '+01:00', label: 'UTC+1 — Berlin / Paris' },
  { value: '-05:00', label: 'UTC-5 — New York (EST)' },
  { value: '-08:00', label: 'UTC-8 — Los Angeles (PST)' },
];

const section = ref<'general' | 'branding'>('general');
const authStore = useAuthStore();
const orgName = ref('');
const timezone = ref('+07:00');
// Login branding fields
const logoUrl = ref('');
const slogan = ref('');
const copyright = ref('');
const emailDomain = ref('');
const logoBroken = ref(false);
const original = ref({
  name: '', timezone: '+07:00',
  logoUrl: '', slogan: '', copyright: '', emailDomain: '',
});
const saving = ref(false);
const loadState = ref<'loading' | 'ready' | 'error'>('loading');
const error = ref('');
const saved = ref(false);

// ── Media picker (chọn logo từ kho ảnh) ──────────────────────────────────────
interface MediaItem { id: string; name: string; url: string | null; thumbnailUrl: string | null }
const mediaDialog = ref(false);
const mediaLoading = ref(false);
const mediaError = ref('');
const mediaItems = ref<MediaItem[]>([]);
const fileInput = ref<HTMLInputElement | null>(null);
const uploading = ref(false);

async function loadMedia() {
  const res = await api.get('/media', { params: { kind: 'image', limit: 60 } });
  mediaItems.value = (res.data.items ?? []).filter((m: MediaItem) => m.url || m.thumbnailUrl);
}

const mediaTrigger = ref<HTMLElement | null>(null);

async function openMediaPicker(event: MouseEvent) {
  mediaTrigger.value = event.currentTarget as HTMLElement;
  mediaDialog.value = true;
  mediaLoading.value = true;
  mediaError.value = '';
  try {
    await loadMedia();
  } catch (err: any) {
    mediaError.value =
      err.response?.status === 403
        ? 'Bạn không có quyền truy cập kho ảnh. Có thể dán trực tiếp đường dẫn logo.'
        : 'Không tải được kho ảnh.';
  } finally {
    mediaLoading.value = false;
  }
}

function triggerUpload() {
  fileInput.value?.click();
}

// Upload ảnh từ máy vào kho (visibility public → dùng làm logo trang login công khai),
// rồi lấy publicUrl. Upload chỉ trả {id,name} (không có url) → re-list tìm theo id.
async function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ''; // reset để chọn lại cùng tệp vẫn kích hoạt change
  if (!file) return;
  uploading.value = true;
  mediaError.value = '';
  try {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('visibility', 'public');
    const up = await api.post('/media/upload', fd);
    const id = up.data?.assets?.[0]?.id;
    await loadMedia();
    const just = mediaItems.value.find((m) => m.id === id);
    if (just?.url) {
      logoUrl.value = just.url;
      logoBroken.value = false;
      mediaDialog.value = false;
    }
  } catch (err: any) {
    mediaError.value =
      err.response?.status === 403
        ? 'Bạn không có quyền tải ảnh lên kho (cần quyền media:create).'
        : err.response?.data?.error || 'Tải ảnh lên thất bại.';
  } finally {
    uploading.value = false;
  }
}

function pickMedia(m: MediaItem) {
  if (m.url) {
    logoUrl.value = m.url;
    logoBroken.value = false;
  }
  mediaDialog.value = false;
}


// Tick mỗi giây để preview "Bây giờ tại tổ chức" cập nhật theo offset chọn.
const nowTick = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;

const previewNow = computed(() =>
  formatInOrgTz(new Date(nowTick.value), timezone.value, { withSeconds: true }),
);

const canSave = computed(() => {
  if (!orgName.value.trim()) return false;
  return (
    orgName.value.trim() !== original.value.name ||
    timezone.value !== original.value.timezone ||
    logoUrl.value.trim() !== original.value.logoUrl ||
    slogan.value.trim() !== original.value.slogan ||
    copyright.value.trim() !== original.value.copyright ||
    emailDomain.value.trim() !== original.value.emailDomain
  );
});

// Đổi đường dẫn logo → reset cờ "ảnh hỏng" để preview thử lại.
watch(logoUrl, () => { logoBroken.value = false; });

// Placeholder email cho preview — khớp logic LoginView (#3: kèm SĐT mẫu).
const previewEmailPlaceholder = computed(() => {
  const d = emailDomain.value.trim();
  return d ? `user@${d} hoặc ${SAMPLE_PHONE}` : `admin@hs.com hoặc ${SAMPLE_PHONE}`;
});

async function fetchOrg() {
  loadState.value = 'loading';
  try {
    const res = await api.get('/organization');
    orgName.value = res.data.name ?? '';
    timezone.value = res.data.timezone ?? '+07:00';
    logoUrl.value = res.data.logoUrl ?? '';
    slogan.value = res.data.slogan ?? '';
    copyright.value = res.data.copyright ?? '';
    emailDomain.value = res.data.emailDomain ?? '';
    original.value = {
      name: orgName.value,
      timezone: timezone.value,
      logoUrl: logoUrl.value,
      slogan: slogan.value,
      copyright: copyright.value,
      emailDomain: emailDomain.value,
    };
    loadState.value = 'ready';
  } catch {
    loadState.value = 'error';
  }
}


async function handleSave() {
  if (saving.value || !authStore.isOwner || !canSave.value) return;
  saving.value = true;
  error.value = '';
  saved.value = false;
  try {
    const res = await api.put('/organization', {
      name: orgName.value.trim(),
      timezone: timezone.value,
      logoUrl: logoUrl.value.trim(),
      slogan: slogan.value.trim(),
      copyright: copyright.value.trim(),
      emailDomain: emailDomain.value.trim(),
    });
    orgName.value = res.data.name ?? orgName.value;
    timezone.value = res.data.timezone ?? timezone.value;
    logoUrl.value = res.data.logoUrl ?? '';
    slogan.value = res.data.slogan ?? '';
    copyright.value = res.data.copyright ?? '';
    emailDomain.value = res.data.emailDomain ?? '';
    original.value = {
      name: orgName.value,
      timezone: timezone.value,
      logoUrl: logoUrl.value,
      slogan: slogan.value,
      copyright: copyright.value,
      emailDomain: emailDomain.value,
    };
    // Cập nhật cache offset toàn app + auth store để các component khác đổi format luôn.
    refreshOrgTimezone(timezone.value);
    if (authStore.user) authStore.user.orgTimezone = timezone.value;
    saved.value = true;
    setTimeout(() => {
      saved.value = false;
    }, 3000);
  } catch (err: any) {
    error.value = err.response?.data?.error || 'Lỗi lưu thông tin tổ chức';
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  fetchOrg();
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer);
});
</script>

<style scoped>
.org-settings-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, .85fr);
  align-items: start;
  gap: 24px;
  container-type: inline-size;
}
.org-settings-layout > header { grid-column: 1 / -1; }
.org-switch { display: flex; align-items: center; gap: 2px; height: var(--ui-h-ctrl, 34px); padding: 2px; background: var(--surface, #fff); border: 1px solid var(--pilot-border, var(--line)); border-radius: var(--ui-r-ctrl, 8px); width: fit-content; max-width: 100%; }
.org-switch button { display: inline-flex; align-items: center; border: 0; background: transparent; color: var(--ink-2); height: 28px; padding: 0 12px; font: inherit; font-weight: 600; font-size: 13px; border-radius: 6px; cursor: pointer; }
.org-switch button[aria-pressed="true"] { background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
.org-logo { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: 10px; }
.org-clock { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: .85rem; margin-top: 16px; }
@container (max-width: 650px) { .org-logo { grid-template-columns: auto 1fr; } .org-logo-url { grid-column: 1 / -1; grid-row: 2; } .org-logo .v-btn { justify-self: start; } }
.org-form-col { display: grid; gap: 16px; min-width: 0; }
.org-section { padding: clamp(16px, 2vw, 22px); border-color: var(--pilot-border, var(--line)); border-radius: var(--ui-r-card, 12px) !important; }
.org-section h2 { margin: 0 0 16px; font-size: 1rem; }
.org-preview-col { min-width: 0; background: var(--surface-2); border: 1px solid var(--pilot-border); border-radius: 12px; padding: 16px; }
.org-preview-col :deep(.login-card) { width: 100%; height: auto; min-height: 320px; box-shadow: none; border-radius: 8px; }
.org-preview-col :deep(.login-brand), .org-preview-col :deep(.login-form-wrap) { padding: clamp(12px, 2vw, 24px); min-width: 0; }
@container (max-width: 800px) { .org-form-col, .org-preview-col { grid-column: 1 / -1; } }
@container (max-width: 530px) { .org-preview-col :deep(.login-card) { flex-direction: column; } }

.media-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 12px;
}
.media-cell { cursor: pointer; transition: box-shadow 0.15s; }
.media-cell:hover { box-shadow: 0 2px 12px rgba(0, 0, 0, 0.18); }
.media-name {
  font-size: 12px;
  padding: 4px 6px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
