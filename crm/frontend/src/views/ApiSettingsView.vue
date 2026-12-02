<template>
  <div class="api-wrap">
    <h1 class="text-h6 font-weight-bold mb-4 d-flex align-center gap-2">
      <v-icon color="primary">mdi-api</v-icon>
      API &amp; Webhook
    </h1>

    <!-- API Key section -->
    <v-card class="mb-4">
      <v-card-title class="text-body-1">API Key</v-card-title>
      <v-card-text>
        <v-text-field
          v-model="apiKey"
          label="API Key"
          readonly
          :append-inner-icon="revealedApiKey ? 'mdi-content-copy' : undefined"
          @click:append-inner="copyKey"
        />
        <v-btn
          v-if="auth.canAccess('webhook', 'create')"
          color="primary"
          variant="outlined"
          prepend-icon="mdi-refresh"
          :loading="generatingKey"
          @click="generateKey"
        >
          Tạo key mới
        </v-btn>
      </v-card-text>
    </v-card>

    <!-- Webhook section -->
    <v-card class="mb-4">
      <v-card-title class="text-body-1">Webhook</v-card-title>
      <v-card-text>
        <v-text-field
          v-model="webhookUrl"
          label="Webhook URL"
          placeholder="https://your-server.com/webhook"
          :readonly="!auth.canAccess('webhook', 'edit')"
          class="mb-2"
        />
        <v-text-field
          v-model="webhookSecret"
          label="Secret (HMAC)"
          :placeholder="hasWebhookSecret ? 'Đã cấu hình' : undefined"
          :readonly="!auth.canAccess('webhook', 'edit')"
          :type="showWebhookSecret ? 'text' : 'password'"
          :append-inner-icon="showWebhookSecret ? 'mdi-eye-off' : 'mdi-eye'"
          @click:append-inner="showWebhookSecret = !showWebhookSecret"
          class="mb-3"
        />
        <div v-if="auth.canAccess('webhook', 'edit')" class="d-flex gap-2">
          <v-btn color="primary" :loading="saving" @click="saveWebhook">Lưu</v-btn>
          <v-btn variant="outlined" :loading="testing" @click="testWebhook">Test Webhook</v-btn>
        </div>
      </v-card-text>
    </v-card>

    <v-card class="mb-4">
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

    <AiConfigDialog
      v-model="showAiConfig"
      :loading="aiSaving"
      :config="aiConfig"
      @save="saveAiConfig"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { api } from '@/api';
import { useAuthStore } from '@/stores/auth';
import AiConfigDialog from '@/components/ai/ai-config-dialog.vue';

const auth = useAuthStore();
const apiKey = ref('');
const revealedApiKey = ref(false);
const generatingKey = ref(false);
const webhookUrl = ref('');
const webhookSecret = ref('');
const hasWebhookSecret = ref(false);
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

async function loadApiKey() {
  try {
    const res = await api.get('/settings/api-key');
    apiKey.value = res.data.key ?? '';
  } catch {
    apiKey.value = '';
  }
}

async function loadWebhook() {
  try {
    const res = await api.get('/settings/webhook');
    webhookUrl.value = res.data.url ?? '';
    hasWebhookSecret.value = Boolean(res.data.secretConfigured);
  } catch {
    webhookUrl.value = '';
    webhookSecret.value = '';
    hasWebhookSecret.value = false;
  }
}

async function loadAiConfig() {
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
  generatingKey.value = true;
  try {
    const res = await api.post('/settings/api-key/generate');
    apiKey.value = res.data.key ?? '';
    revealedApiKey.value = Boolean(res.data.key);
    showSnack('API key mới đã được tạo');
  } catch {
    showSnack('Tạo key thất bại', 'error');
  } finally {
    generatingKey.value = false;
  }
}

async function copyKey() {
  if (!revealedApiKey.value || !apiKey.value) return;
  await navigator.clipboard.writeText(apiKey.value);
  showSnack('Đã sao chép API key');
}

async function saveWebhook() {
  saving.value = true;
  try {
    await api.put('/settings/webhook', {
      url: webhookUrl.value,
      ...(webhookSecret.value && { secret: webhookSecret.value }),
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
  await Promise.all([loadApiKey(), loadWebhook(), loadAiConfig()]);
});
</script>

<style scoped>
.api-wrap { max-width: 720px; }
.api-wrap :deep(.v-card) { border-radius: var(--ui-r-card, 12px) !important; }
</style>
