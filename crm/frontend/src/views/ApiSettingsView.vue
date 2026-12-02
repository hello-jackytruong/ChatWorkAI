<template>
  <div class="api-wrap">
    <h1 class="text-h6 font-weight-bold mb-4 d-flex align-center gap-2">
      <v-icon color="primary">mdi-api</v-icon>
      API &amp; Webhook
    </h1>

    <v-card v-if="canListKeys" class="mb-4">
      <v-card-title class="text-body-1">Khóa Public API</v-card-title>
      <v-card-text>
        <v-alert v-if="hasLegacyKey" type="warning" variant="tonal" class="mb-3">
          Khóa cũ đã ngừng xác thực. Cấp khóa có phạm vi cho từng tích hợp và cập nhật ứng dụng đang kết nối.
        </v-alert>
        <v-progress-linear v-if="loadingKeys" indeterminate class="mb-3" />
        <p v-else-if="!credentials.length" class="text-body-2">Chưa có khóa Public API.</p>
        <v-list v-else class="pa-0">
          <v-list-item v-for="credential in credentials" :key="credential.id" class="px-0">
            <v-list-item-title>{{ credential.name }} · {{ credential.fingerprint }}</v-list-item-title>
            <div class="text-body-2">{{ credentialStatus(credential) }} · Hết hạn {{ new Date(credential.expiresAt).toLocaleString('vi-VN') }}</div>
            <div class="text-body-2">{{ credential.scopes.join(', ') }}</div>
            <details class="text-body-2">
              <summary>Phạm vi đã cấp</summary>
              <div v-for="field in allowlists" :key="field.key" class="scope-ids">
                {{ field.label }}: {{ credential[field.key].join(', ') || '—' }}
              </div>
              <div v-if="credential.delegatedUserId" class="scope-ids">Nhân viên: {{ credential.delegatedUserId }}</div>
            </details>
            <div v-if="!credential.revokedAt" class="d-flex flex-wrap ga-2 my-2">
              <v-btn v-if="canRotateKeys && isActive(credential)" size="small" variant="outlined" @click="confirmAction = { kind: 'rotate', credential }">
                Xoay khóa
              </v-btn>
              <v-btn v-if="canRevokeKeys" size="small" color="error" variant="text" @click="confirmAction = { kind: 'revoke', credential }">
                Thu hồi
              </v-btn>
            </div>
          </v-list-item>
        </v-list>
      </v-card-text>
    </v-card>

    <v-card v-if="canCreateKeys" class="mb-4">
      <v-card-title class="text-body-1">Cấp khóa tích hợp</v-card-title>
      <v-card-text>
        <v-form @submit.prevent="generateKey">
          <v-text-field v-model="draft.name" label="Tên tích hợp" maxlength="120" required />
          <v-select v-model="draft.scopes" :items="scopeOptions" label="Thao tác được phép" multiple chips />
          <v-textarea
            v-for="field in visibleAllowlists"
            :key="field.key"
            v-model="draft[field.key]"
            :label="field.label"
            hint="Nhập ID, phân tách bằng dấu phẩy hoặc xuống dòng"
            rows="2"
            auto-grow
          />
          <v-text-field v-model="draft.delegatedUserId" label="ID nhân viên được ủy quyền (không bắt buộc)" />
          <v-text-field v-model="draft.expiresAt" type="datetime-local" label="Thời điểm hết hạn" required />
          <v-btn color="primary" type="submit" :loading="generatingKey" :disabled="!draft.scopes.length">Cấp khóa</v-btn>
        </v-form>
      </v-card-text>
    </v-card>

    <v-card v-if="canViewWebhook" class="mb-4">
      <v-card-title class="text-body-1">Webhook</v-card-title>
      <v-card-text>
        <v-text-field
          v-model="webhookUrl"
          :readonly="!canEditWebhook"
          label="Webhook URL"
          placeholder="https://your-server.com/webhook"
          class="mb-2"
        />
        <v-text-field
          v-if="canEditWebhook"
          v-model="webhookSecret"
          label="Đổi secret (HMAC)"
          :placeholder="maskedWebhookSecret || 'Nhập secret mới'"
          :type="showWebhookSecret ? 'text' : 'password'"
          :append-inner-icon="showWebhookSecret ? 'mdi-eye-off' : 'mdi-eye'"
          @click:append-inner="showWebhookSecret = !showWebhookSecret"
          class="mb-3"
        />
        <div v-if="canEditWebhook" class="d-flex gap-2">
          <v-btn color="primary" :loading="saving" @click="saveWebhook">Lưu</v-btn>
          <v-btn variant="outlined" :loading="testing" @click="testWebhook">Test Webhook</v-btn>
        </div>
      </v-card-text>
    </v-card>

    <v-card v-if="canEditAi" class="mb-4">
      <v-card-title class="text-body-1 d-flex align-center">
        AI Assistant
        <v-spacer />
        <v-btn color="primary" variant="outlined" @click="showAiConfig = true">Cấu hình AI</v-btn>
      </v-card-title>
      <v-card-text>
        <div class="text-body-2">Provider: <strong>{{ aiConfig.provider }}</strong></div>
        <div class="text-body-2">Model: <strong>{{ aiConfig.model }}</strong></div>
        <div class="text-body-2">Quota/ngày: <strong>{{ aiConfig.maxDaily }}</strong></div>
        <div class="text-body-2">Trạng thái: <strong>{{ aiConfig.enabled ? 'Bật' : 'Tắt' }}</strong></div>
      </v-card-text>
    </v-card>

    <!-- API Docs -->
    <v-card>
      <v-card-title class="text-body-1">API Documentation</v-card-title>
      <v-card-text>
        <div class="mb-3">Địa chỉ tài liệu mẫu: <code>https://docs.example.com/</code></div>
        <pre style="font-size: 12px; overflow-x: auto; white-space: pre-wrap;">Header: X-API-Key: your-key

GET  /api/public/contacts
POST /api/public/contacts
GET  /api/public/conversations
POST /api/public/messages/send
GET  /api/public/appointments
POST /api/public/appointments

Webhook events:
- message.received
- message.sent
- contact.created
- zalo.connected
- zalo.disconnected</pre>
      </v-card-text>
    </v-card>

    <v-snackbar v-model="snack.show" :color="snack.color" :timeout="3000">
      {{ snack.text }}
    </v-snackbar>

    <v-dialog :model-value="!!newKey" max-width="620" persistent>
      <v-card title="Lưu khóa API">
        <v-card-text>
          <p class="mb-3">Sao chép khóa này vào nơi lưu bí mật của tích hợp. Khóa chỉ hiển thị một lần.</p>
          <v-text-field :model-value="newKey" label="Khóa API" readonly density="compact" />
        </v-card-text>
        <v-card-actions>
          <v-btn @click="newKey = ''">Đóng</v-btn>
          <v-spacer />
          <v-btn color="primary" @click="copyKey">Sao chép khóa</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog :model-value="!!confirmAction" max-width="440" persistent>
      <v-card v-if="confirmAction" :title="confirmAction.kind === 'rotate' ? 'Xoay khóa API' : 'Thu hồi khóa API'">
        <v-card-text>{{ confirmAction.credential.name }} sẽ ngừng xác thực bằng khóa hiện tại ngay sau thao tác này.</v-card-text>
        <v-card-actions>
          <v-btn :disabled="changingKey" @click="confirmAction = null">Hủy</v-btn>
          <v-spacer />
          <v-btn :loading="changingKey" :color="confirmAction.kind === 'rotate' ? 'primary' : 'error'" @click="changeKey">
            {{ confirmAction.kind === 'rotate' ? 'Xoay khóa' : 'Thu hồi' }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <AiConfigDialog
      v-model="showAiConfig"
      :loading="aiSaving"
      :config="aiConfig"
      @save="saveAiConfig"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted } from 'vue';
import { api } from '@/api';
import { useAuthStore } from '@/stores/auth';
import AiConfigDialog from '@/components/ai/ai-config-dialog.vue';

const auth = useAuthStore();
const canListKeys = computed(() => auth.canAccess('public_api'));
const canCreateKeys = computed(() => auth.canAccess('public_api', 'create'));
const canRotateKeys = computed(() => auth.canAccess('public_api', 'edit'));
const canRevokeKeys = computed(() => auth.canAccess('public_api', 'delete'));
const canViewWebhook = computed(() => auth.canAccess('webhook'));
const canEditWebhook = computed(() => auth.canAccess('webhook', 'edit'));
const canEditAi = computed(() => auth.canAccess('ai', 'edit'));

const scopeOptions = [
  { title: 'Đọc khách hàng', value: 'contacts:read' },
  { title: 'Tạo khách hàng', value: 'contacts:create' },
  { title: 'Sửa khách hàng', value: 'contacts:edit' },
  { title: 'Đọc danh sách hội thoại', value: 'conversations:read' },
  { title: 'Đọc tin nhắn', value: 'messages:read' },
  { title: 'Gửi tin nhắn', value: 'messages:send' },
  { title: 'Đọc lịch hẹn', value: 'appointments:read' },
  { title: 'Tạo lịch hẹn', value: 'appointments:create' },
];
const conversationScopes = ['conversations:read', 'messages:read', 'messages:send'];
const allowlists = [
  { key: 'contactIds', label: 'ID khách hàng', scopes: ['contacts:read', 'contacts:edit', 'appointments:read', 'appointments:create', ...conversationScopes] },
  { key: 'conversationIds', label: 'ID hội thoại', scopes: [...conversationScopes, 'appointments:read'] },
  { key: 'appointmentIds', label: 'ID lịch hẹn', scopes: ['appointments:read'] },
  { key: 'zaloAccountIds', label: 'ID nick Zalo', scopes: [...conversationScopes, 'appointments:read'] },
] as const;
type AllowlistField = typeof allowlists[number]['key'];
type Credential = Record<AllowlistField, string[]> & {
  id: string; name: string; fingerprint: string; scopes: string[]; delegatedUserId: string | null;
  expiresAt: string; revokedAt: string | null;
};
const draft = ref({
  name: '', scopes: [] as string[], expiresAt: '', delegatedUserId: '',
  contactIds: '', conversationIds: '', appointmentIds: '', zaloAccountIds: '',
});
const visibleAllowlists = computed(() => allowlists.filter((field) =>
  draft.value.scopes.some((scope) => (field.scopes as readonly string[]).includes(scope)),
));
const credentials = ref<Credential[]>([]);
const newKey = ref('');
const hasLegacyKey = ref(false);
const loadingKeys = ref(false);
const generatingKey = ref(false);
const confirmAction = ref<{ kind: 'rotate' | 'revoke'; credential: Credential } | null>(null);
const changingKey = ref(false);
const webhookUrl = ref('');
const webhookSecret = ref('');
const maskedWebhookSecret = ref('');
const showWebhookSecret = ref(false);
const saving = ref(false);
const testing = ref(false);
const showAiConfig = ref(false);
const aiSaving = ref(false);
const aiConfig = ref({ provider: 'anthropic', model: 'claude-sonnet-4-6', maxDaily: 500, enabled: true });

const snack = ref({ show: false, text: '', color: 'success' });

function showSnack(text: string, color = 'success') {
  snack.value = { show: true, text, color };
}

function isActive(credential: Credential) {
  return !credential.revokedAt && Date.parse(credential.expiresAt) > Date.now();
}

function credentialStatus(credential: Credential) {
  if (credential.revokedAt) return 'Đã thu hồi';
  return isActive(credential) ? 'Đang hoạt động' : 'Đã hết hạn';
}

async function loadApiKeys() {
  if (!canListKeys.value) return;
  loadingKeys.value = true;
  try {
    const res = await api.get('/settings/api-key');
    credentials.value = res.data.credentials;
    hasLegacyKey.value = res.data.hasLegacyKey;
  } catch {
    showSnack('Không tải được danh sách khóa', 'error');
  } finally {
    loadingKeys.value = false;
  }
}

async function loadWebhook() {
  if (!canViewWebhook.value) return;
  try {
    const res = await api.get('/settings/webhook');
    webhookUrl.value = res.data.url ?? '';
    maskedWebhookSecret.value = res.data.secret ?? '';
  } catch {
    webhookUrl.value = '';
    maskedWebhookSecret.value = '';
  }
}

async function loadAiConfig() {
  if (!canEditAi.value) return;
  try {
    const res = await api.get('/ai/config');
    aiConfig.value = {
      provider: res.data.provider,
      model: res.data.model,
      maxDaily: res.data.maxDaily,
      enabled: res.data.enabled,
    };
  } catch {
    aiConfig.value = { provider: 'anthropic', model: 'claude-sonnet-4-6', maxDaily: 500, enabled: true };
  }
}

async function generateKey() {
  const expiresAt = new Date(draft.value.expiresAt);
  if (!(expiresAt.getTime() > Date.now())) {
    showSnack('Chọn thời điểm hết hạn trong tương lai', 'error');
    return;
  }
  const ids = Object.fromEntries(visibleAllowlists.value.map((field) => [
    field.key, draft.value[field.key].split(/[\n,]/).map((id) => id.trim()).filter(Boolean),
  ]));
  generatingKey.value = true;
  try {
    const res = await api.post('/settings/api-key/generate', {
      ...ids, name: draft.value.name, scopes: draft.value.scopes, expiresAt: expiresAt.toISOString(),
      delegatedUserId: draft.value.delegatedUserId.trim() || undefined,
    });
    newKey.value = res.data.key;
    await loadApiKeys();
  } catch {
    showSnack('Không cấp được khóa. Kiểm tra quyền, thời hạn và các ID đã chọn.', 'error');
  } finally {
    generatingKey.value = false;
  }
}

async function changeKey() {
  const action = confirmAction.value;
  if (!action) return;
  changingKey.value = true;
  try {
    const path = `/settings/api-key/${encodeURIComponent(action.credential.id)}`;
    if (action.kind === 'rotate') {
      const res = await api.post(`${path}/rotate`);
      newKey.value = res.data.key;
    } else {
      await api.delete(path);
      showSnack('Đã thu hồi khóa API');
    }
    confirmAction.value = null;
    await loadApiKeys();
  } catch {
    showSnack('Không thay đổi được khóa API', 'error');
  } finally {
    changingKey.value = false;
  }
}

async function copyKey() {
  if (!newKey.value) return;
  try {
    await navigator.clipboard.writeText(newKey.value);
    showSnack('Đã sao chép khóa API');
  } catch {
    showSnack('Không sao chép được tự động. Hãy chọn và sao chép khóa.', 'error');
  }
}

async function saveWebhook() {
  saving.value = true;
  try {
    await api.put('/settings/webhook', {
      url: webhookUrl.value,
      secret: webhookSecret.value || undefined,
    });
    webhookSecret.value = '';
    await loadWebhook();
    showSnack('Đã lưu cấu hình webhook');
  } catch {
    showSnack('Lưu thất bại', 'error');
  } finally {
    saving.value = false;
  }
}

async function testWebhook() {
  testing.value = true;
  try {
    const { data } = await api.post('/settings/webhook/test');
    if (data.status === 'delivered') showSnack('Đã gửi sự kiện thử');
    else if (data.status === 'accepted') showSnack('Đích đã nhận sự kiện để xử lý');
    else if (data.status === 'blocked') showSnack('Đích webhook bị chặn', 'error');
    else if (data.status === 'unconfigured') showSnack('Chưa cấu hình đích webhook', 'error');
    else showSnack('Gửi sự kiện thử thất bại', 'error');
  } catch {
    showSnack('Test webhook thất bại', 'error');
  } finally {
    testing.value = false;
  }
}

async function saveAiConfig(value: { provider: string; model: string; maxDaily: number; enabled: boolean }) {
  aiSaving.value = true;
  try {
    const res = await api.put('/ai/config', value);
    aiConfig.value = {
      provider: res.data.provider,
      model: res.data.model,
      maxDaily: res.data.maxDaily,
      enabled: res.data.enabled,
    };
    showAiConfig.value = false;
    showSnack('Đã lưu cấu hình AI');
  } catch {
    showSnack('Lưu cấu hình AI thất bại', 'error');
  } finally {
    aiSaving.value = false;
  }
}

onMounted(async () => {
  await Promise.all([loadApiKeys(), loadWebhook(), loadAiConfig()]);
});
</script>

<style scoped>
.api-wrap { max-width: 720px; }
.api-wrap :deep(.v-card) { border-radius: var(--ui-r-card, 12px) !important; }
.scope-ids { overflow-wrap: anywhere; }
</style>
