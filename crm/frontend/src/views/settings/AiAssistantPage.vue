<template>
  <!-- M53 2026-05-30: Trang cài đặt Trợ Lý AI cho Virtual Chat (KH no-Zalo).
       Admin edit prompt template, toggle on/off, đổi regex skip noise. -->
  <div class="ai-page">
    <header class="ai-page-header">
      <div>
        <h1 class="ai-page-title">🤖 Trợ lý AI cho Chat nội bộ</h1>
        <p class="ai-page-sub">
          Cấu hình prompt và quy tắc cho trợ lý gợi ý sale khai thác thông tin + tự động trích xuất dữ liệu KH.
        </p>
      </div>
      <div v-if="loading" class="loading-pill">⏳ Đang tải...</div>
    </header>

    <div v-if="config" class="ai-page-body">
      <!-- Toggle bật/tắt -->
      <div class="toggle-card">
        <label class="toggle-row">
          <input type="checkbox" v-model="config.aiAssistantEnabled" />
          <div>
            <div class="toggle-label">Bật trợ lý AI</div>
            <div class="toggle-hint">
              Khi tắt: virtual chat vẫn lưu nhật ký bình thường, nhưng AI sẽ không gợi ý + extract thông tin nữa.
            </div>
          </div>
        </label>
      </div>

      <!-- Provider info -->
      <div class="info-card">
        <div class="info-row">
          <span class="info-label">Nhà cung cấp AI</span>
          <span class="info-value">{{ config.provider }} — {{ config.model }}</span>
        </div>
        <div class="info-row">
          <span class="info-label">Quota hôm nay</span>
          <span class="info-value">{{ usage?.usedToday ?? 0 }} / {{ config.maxDaily }} lượt</span>
        </div>
        <div class="info-row">
          <span class="info-label">Còn lại</span>
          <span class="info-value" :class="{ 'low-quota': lowQuota }">
            {{ usage?.remaining ?? config.maxDaily }} lượt
          </span>
        </div>
      </div>

      <!-- Prompt editor -->
      <div class="field-group">
        <label class="field-label">
          Prompt mẫu cho trợ lý AI
          <span class="field-meta">(anh edit để thay đổi cách AI nói chuyện với sale)</span>
        </label>
        <textarea
          v-model="config.aiAssistantPromptTemplate"
          class="prompt-editor"
          rows="20"
          spellcheck="false"
        />
        <div class="field-hint">
          Dùng markdown. Lưu thay đổi sẽ áp dụng ngay cho mọi sale trong tổ chức.
        </div>
      </div>

      <!-- Skip noise regex -->
      <div class="field-group">
        <label class="field-label">
          Quy tắc bỏ qua tin nhắn ngắn (regex)
          <span class="field-meta">(tiết kiệm token — AI không trả lời tin "ok", "ờ", "uhm"...)</span>
        </label>
        <input
          v-model="config.aiAssistantSkipNoisePattern"
          class="regex-input"
          spellcheck="false"
        />
        <div class="field-hint">
          Tin nhắn matching regex này sẽ KHÔNG kích hoạt AI. Mặc định bỏ qua "ok", "ờ", "uhm"...
        </div>
      </div>

      <!-- Actions -->
      <div class="actions">
        <button class="btn-danger-ghost" @click="restoreDefault" :disabled="saving">
          ↺ Khôi phục prompt mặc định
        </button>
        <button class="btn-secondary" @click="testPromptOpen = true" :disabled="saving">
          🧪 Test prompt với tin nhắn mẫu
        </button>
        <button class="btn-primary" @click="save" :disabled="saving">
          {{ saving ? '⏳ Đang lưu...' : '💾 Lưu cài đặt' }}
        </button>
      </div>

      <div v-if="saveMessage" class="save-msg" :class="saveOk ? 'ok' : 'err'">{{ saveMessage }}</div>
    </div>

    <!-- Test prompt modal -->
    <div v-if="testPromptOpen" class="modal-overlay" @click.self="testPromptOpen = false">
      <div class="modal-body">
        <header class="modal-header">
          <h3>🧪 Test prompt</h3>
          <button class="modal-close" @click="testPromptOpen = false">✕</button>
        </header>
        <div class="modal-content">
          <p class="modal-hint">
            Chức năng test prompt với tin nhắn mẫu sẽ ra mắt phiên bản kế tiếp.
            Hiện tại anh có thể test trực tiếp bằng cách mở 1 virtual chat (KH no-Zalo)
            và gửi tin để xem AI phản hồi.
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { api } from '@/api/index';

interface AiAssistantConfig {
  aiAssistantEnabled: boolean;
  aiAssistantPromptTemplate: string | null;
  aiAssistantSkipNoisePattern: string;
  defaultPrompt: string;
  provider: string;
  model: string;
  maxDaily: number;
  enabled: boolean;
}

interface AiUsage {
  usedToday: number;
  maxDaily: number;
  remaining: number;
  enabled: boolean;
}

const loading = ref(true);
const saving = ref(false);
const config = ref<AiAssistantConfig | null>(null);
const usage = ref<AiUsage | null>(null);
const saveMessage = ref('');
const saveOk = ref(false);
const testPromptOpen = ref(false);

const lowQuota = computed(() => {
  if (!usage.value || !config.value) return false;
  return usage.value.remaining < config.value.maxDaily * 0.2;
});

async function load() {
  loading.value = true;
  try {
    const [cfgRes, usageRes] = await Promise.all([
      api.get<AiAssistantConfig>('/ai/assistant-config'),
      api.get<AiUsage>('/ai/usage'),
    ]);
    config.value = cfgRes.data;
    usage.value = usageRes.data;
  } catch (e: any) {
    saveMessage.value = e?.response?.data?.error || e?.message || 'Lỗi tải cài đặt';
    saveOk.value = false;
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!config.value || saving.value) return;
  saving.value = true;
  saveMessage.value = '';
  try {
    // Validate regex client-side
    try {
      new RegExp(config.value.aiAssistantSkipNoisePattern);
    } catch {
      saveMessage.value = 'Regex không hợp lệ';
      saveOk.value = false;
      saving.value = false;
      return;
    }
    await api.put('/ai/assistant-config', {
      aiAssistantEnabled: config.value.aiAssistantEnabled,
      aiAssistantPromptTemplate: config.value.aiAssistantPromptTemplate,
      aiAssistantSkipNoisePattern: config.value.aiAssistantSkipNoisePattern,
    });
    saveMessage.value = '✓ Đã lưu cài đặt';
    saveOk.value = true;
    setTimeout(() => (saveMessage.value = ''), 3000);
  } catch (e: any) {
    saveMessage.value = e?.response?.data?.error || e?.message || 'Lỗi lưu cài đặt';
    saveOk.value = false;
  } finally {
    saving.value = false;
  }
}

function restoreDefault() {
  if (!config.value) return;
  if (!confirm('Khôi phục prompt mặc định? Prompt đã edit sẽ bị thay thế.')) return;
  config.value.aiAssistantPromptTemplate = config.value.defaultPrompt;
}

onMounted(load);
</script>

<style scoped>
.ai-page {
  max-width: 960px;
  padding: 4px 0 24px;
  color: var(--ink, #141a24);
}
.ai-page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 18px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--line, #e7eaf0);
}
.ai-page-title {
  font-size: 19px;
  font-weight: 700;
  margin: 0 0 4px;
  color: var(--ink, #141a24);
}
.ai-page-sub {
  margin: 0;
  color: var(--ink-3, #6b7488);
  font-size: 13px;
}
.loading-pill {
  padding: 4px 10px;
  background: var(--surface-3, #f1f4f9);
  border-radius: 8px;
  font-size: 12px;
  color: var(--ink-3, #6b7488);
}
.ai-page-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.toggle-card {
  background: var(--surface, #fff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
  padding: 14px 16px;
}
.toggle-row {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  cursor: pointer;
}
.toggle-row input { margin-top: 2px; accent-color: var(--brand, #1786be); }
.toggle-label { font-weight: 600; font-size: 13px; color: var(--ink, #141a24); }
.toggle-hint { font-size: 11.5px; color: var(--ink-3, #6b7488); margin-top: 2px; }
.info-card {
  background: var(--surface, #fff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
  padding: 12px 16px;
}
.info-row {
  display: flex;
  justify-content: space-between;
  font-size: 12.5px;
  padding: 4px 0;
}
.info-label { color: var(--ink-3, #6b7488); }
.info-value { font-weight: 500; color: var(--ink, #141a24); }
.info-value.low-quota { color: var(--error, #f04438); }

.field-group {
  background: var(--surface, #fff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
  padding: 14px 16px;
}
.field-label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  margin-bottom: 6px;
  color: var(--ink, #141a24);
}
.field-meta {
  color: var(--ink-3, #6b7488);
  font-weight: 400;
  font-size: 11.5px;
}
.field-hint {
  font-size: 11.5px;
  color: var(--ink-3, #6b7488);
  margin-top: 5px;
}
.prompt-editor {
  width: 100%;
  min-height: 360px;
  padding: 12px;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-ctrl, 8px);
  font-family: ui-monospace, 'JetBrains Mono', Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
  background: var(--surface-2, #f7f9fc);
  color: var(--ink, #141a24);
  resize: vertical;
  outline: none;
}
.prompt-editor:focus,
.regex-input:focus {
  border-color: var(--brand, #1786be);
  box-shadow: 0 0 0 2px var(--brand-soft, #e4f1f8);
}
.regex-input {
  width: 100%;
  height: var(--ui-h-ctrl, 34px);
  padding: 0 12px;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-ctrl, 8px);
  background: var(--surface, #fff);
  color: var(--ink, #141a24);
  font-family: ui-monospace, monospace;
  font-size: 12.5px;
  outline: none;
}
.actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  padding: 14px 0;
  border-top: 1px solid var(--line, #e7eaf0);
  flex-wrap: wrap;
}
.btn-primary,
.btn-secondary,
.btn-danger-ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: var(--ui-h-ctrl, 34px);
  padding: 0 14px;
  border-radius: var(--ui-r-ctrl, 8px);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.btn-primary {
  border: none;
  background: var(--brand, #1786be);
  color: #fff;
}
.btn-primary:hover:not(:disabled) { background: var(--brand-600, #0f6fa0); }
.btn-primary:disabled { opacity: 0.6; cursor: not-allowed; }
.btn-secondary {
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #fff);
  color: var(--ink-2, #475066);
}
.btn-secondary:hover { background: var(--surface-3, #f1f4f9); }
.btn-danger-ghost {
  border: 1px solid color-mix(in srgb, var(--error, #f04438) 38%, transparent);
  background: var(--surface, #fff);
  color: var(--error, #f04438);
}
.btn-danger-ghost:hover { background: var(--error-soft, #fdeceb); }
.save-msg {
  text-align: right;
  font-size: 12px;
  padding: 6px;
}
.save-msg.ok { color: var(--success, #12b76a); }
.save-msg.err { color: var(--error, #f04438); }

/* Modal */
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1200;
}
.modal-body {
  background: var(--surface, #fff);
  color: var(--ink, #141a24);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-modal, 14px);
  width: 480px;
  max-width: calc(100vw - 24px);
  max-height: 80vh;
  overflow: auto;
}
.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 13px 16px;
  border-bottom: 1px solid var(--line, #e7eaf0);
}
.modal-header h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--ink, #141a24); }
.modal-close {
  background: none;
  border: none;
  font-size: 16px;
  cursor: pointer;
  color: var(--ink-3, #6b7488);
}
.modal-content { padding: 16px; }
.modal-hint { font-size: 13px; color: var(--ink-3, #6b7488); line-height: 1.6; }
</style>
