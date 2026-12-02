<template>
  <!-- M53 2026-05-30: Trang cài đặt Trợ Lý AI cho Virtual Chat (KH no-Zalo).
       Admin edit prompt template, toggle on/off, đổi regex skip noise. -->
  <div class="crm-pilot ai-page">
    <header class="ai-page-header">
      <div>
        <h1 class="ai-page-title">Trợ lý AI cho Chat nội bộ</h1>
        <p class="ai-page-sub">
          Cấu hình prompt và quy tắc cho trợ lý gợi ý sale khai thác thông tin + tự động trích xuất dữ liệu KH.
        </p>
      </div>
      <div v-if="loading" class="loading-pill">Đang tải...</div>
    </header>

    <div v-if="config" class="ai-page-body">
      <!-- Toggle bật/tắt -->
      <div class="toggle-card">
        <label class="toggle-row">
          <span class="ai-switch" :class="{ 'is-on': config.aiAssistantEnabled }">
            <input
              type="checkbox"
              v-model="config.aiAssistantEnabled"
              class="ai-switch-input"
            />
            <span class="ai-switch-track" aria-hidden="true">
              <span class="ai-switch-thumb" />
            </span>
          </span>
          <div class="toggle-copy">
            <div class="toggle-head">
              <span class="toggle-label">Bật trợ lý AI</span>
              <span
                class="ai-status-pill"
                :class="config.aiAssistantEnabled ? 'is-on' : 'is-off'"
              >
                {{ config.aiAssistantEnabled ? 'Đang bật' : 'Đang tắt' }}
              </span>
            </div>
            <div class="toggle-hint">
              Khi tắt: virtual chat vẫn lưu nhật ký bình thường, nhưng AI sẽ không gợi ý + extract thông tin nữa.
            </div>
          </div>
        </label>
      </div>

      <!-- Provider info -->
      <div class="info-grid">
        <div class="info-tile">
          <span class="info-label">Nhà cung cấp AI</span>
          <span class="info-value">{{ config.provider }} — {{ config.model }}</span>
        </div>
        <div class="info-tile">
          <span class="info-label">Quota hôm nay</span>
          <span class="info-value num">{{ usage?.usedToday ?? 0 }} / {{ config.maxDaily }} lượt</span>
        </div>
        <div class="info-tile">
          <span class="info-label">Còn lại</span>
          <span class="info-value num" :class="{ 'low-quota': lowQuota }">
            {{ usage?.remaining ?? config.maxDaily }} lượt
          </span>
        </div>
      </div>

      <!-- Prompt editor -->
      <div class="field-group">
        <label class="field-label">
          Prompt mẫu cho trợ lý AI
          <span class="field-meta">(chỉnh sửa cách AI gợi ý và phản hồi cho sale)</span>
        </label>
        <textarea
          v-model="config.aiAssistantPromptTemplate"
          class="prompt-editor"
          rows="18"
          spellcheck="false"
        />
        <div class="field-hint">
          Hỗ trợ Markdown. Lưu thay đổi sẽ áp dụng ngay cho mọi sale trong tổ chức.
        </div>
      </div>

      <!-- Skip noise regex -->
      <div class="field-group">
        <label class="field-label">
          Quy tắc bỏ qua tin nhắn ngắn (regex)
          <span class="field-meta">(tiết kiệm token — AI không phản hồi tin "ok", "ờ", "uhm"...)</span>
        </label>
        <input
          v-model="config.aiAssistantSkipNoisePattern"
          class="regex-input"
          spellcheck="false"
        />
        <div class="field-hint">
          Tin nhắn khớp regex này sẽ KHÔNG kích hoạt AI. Mặc định bỏ qua "ok", "ờ", "uhm"...
        </div>
      </div>

      <!-- Actions -->
      <div class="actions">
        <button type="button" class="btn-danger-ghost" @click="restoreDefault" :disabled="saving">
          Khôi phục prompt mặc định
        </button>
        <div class="actions-right">
          <button type="button" class="btn-secondary" @click="testPromptOpen = true" :disabled="saving">
            Test prompt mẫu
          </button>
          <button type="button" class="btn-primary" @click="save" :disabled="saving">
            {{ saving ? 'Đang lưu...' : 'Lưu cài đặt' }}
          </button>
        </div>
      </div>

      <div v-if="saveMessage" class="save-msg" :class="saveOk ? 'ok' : 'err'" role="status">
        {{ saveMessage }}
      </div>
    </div>

    <!-- Test prompt modal -->
    <div v-if="testPromptOpen" class="modal-overlay" @click.self="testPromptOpen = false">
      <div class="modal-body" role="dialog" aria-modal="true" aria-label="Test prompt">
        <header class="modal-header">
          <h3>Test prompt mẫu</h3>
          <button type="button" class="modal-close" aria-label="Đóng" @click="testPromptOpen = false">✕</button>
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
  margin: 0 auto;
  padding: 16px 20px 32px;
  color: var(--ink, #141a24);
}
.ai-page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 18px;
  padding-bottom: 14px;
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
  padding: 5px 12px;
  background: var(--surface-3, #f1f4f9);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-3, #6b7488);
}
.ai-page-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.toggle-card {
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
  padding: 14px 16px;
}
.toggle-row {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  cursor: pointer;
}
.toggle-copy {
  flex: 1;
  min-width: 0;
}
.toggle-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ai-switch {
  position: relative;
  display: inline-flex;
  flex: none;
  margin-top: 2px;
}
.ai-switch-input {
  position: absolute;
  inset: 0;
  opacity: 0;
  width: 40px;
  height: 22px;
  margin: 0;
  cursor: pointer;
}
.ai-switch-track {
  width: 40px;
  height: 22px;
  border-radius: 999px;
  background: var(--ink-4, #97a0b3);
  padding: 2px;
  transition: background-color 0.16s ease;
  display: flex;
  align-items: center;
}
.ai-switch.is-on .ai-switch-track {
  background: var(--brand, #1786be);
}
.ai-switch-thumb {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.25);
  transition: transform 0.16s ease;
}
.ai-switch.is-on .ai-switch-thumb {
  transform: translateX(18px);
}
.ai-switch-input:focus-visible + .ai-switch-track {
  outline: 2px solid var(--brand, #1786be);
  outline-offset: 2px;
}
.ai-status-pill {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.ai-status-pill.is-on {
  background: var(--success-soft, #e7f7ef);
  color: #047857;
}
.ai-status-pill.is-off {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink-3, #6b7488);
}
.toggle-label { font-weight: 600; font-size: 13.5px; color: var(--ink, #141a24); }
.toggle-hint { font-size: 12px; color: var(--ink-3, #6b7488); margin-top: 3px; line-height: 1.45; }

.info-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.info-tile {
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
  padding: 12px 14px;
  display: grid;
  gap: 4px;
}
.info-label { font-size: 11.5px; color: var(--ink-3, #6b7488); font-weight: 600; }
.info-value { font-weight: 700; font-size: 13.5px; color: var(--ink, #141a24); overflow-wrap: anywhere; }
.info-value.low-quota { color: var(--error, #f04438); }

.field-group {
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-card, 12px);
  padding: 16px;
}
.field-label {
  display: block;
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
  color: var(--ink, #141a24);
}
.field-meta {
  color: var(--ink-3, #6b7488);
  font-weight: 400;
  font-size: 12px;
}
.field-hint {
  font-size: 12px;
  color: var(--ink-3, #6b7488);
  margin-top: 6px;
}
.prompt-editor {
  width: 100%;
  min-height: 320px;
  padding: 12px;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-ctrl, 8px);
  font-family: ui-monospace, 'JetBrains Mono', Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.6;
  background: var(--surface-2, #f7f9fc);
  color: var(--ink, #141a24);
  resize: vertical;
  outline: none;
  box-sizing: border-box;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.prompt-editor:focus,
.regex-input:focus {
  border-color: var(--brand, #1786be);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--brand, #1786be) 18%, transparent);
}
.regex-input {
  width: 100%;
  height: var(--ui-h-ctrl, 34px);
  padding: 0 12px;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-ctrl, 8px);
  background: var(--surface-2, #f7f9fc);
  color: var(--ink, #141a24);
  font-family: ui-monospace, monospace;
  font-size: 12.5px;
  outline: none;
  box-sizing: border-box;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.actions {
  display: flex;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  padding: 14px 0 4px;
  border-top: 1px solid var(--line, #e7eaf0);
  flex-wrap: wrap;
}
.actions-right {
  display: flex;
  gap: 8px;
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
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.btn-primary {
  border: none;
  background: var(--brand, #1786be);
  color: #ffffff;
}
.btn-primary:hover:not(:disabled) { background: var(--brand-600, #0f6fa0); }
.btn-primary:disabled,
.btn-secondary:disabled,
.btn-danger-ghost:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-secondary {
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  color: var(--ink-2, #475066);
}
.btn-secondary:hover:not(:disabled) {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink, #141a24);
}
.btn-danger-ghost {
  border: 1px solid color-mix(in srgb, var(--error, #f04438) 38%, transparent);
  background: var(--surface, #ffffff);
  color: var(--error, #b91c1c);
}
.btn-danger-ghost:hover:not(:disabled) { background: var(--error-soft, #fdeceb); }
.save-msg {
  padding: 8px 12px;
  border-radius: var(--ui-r-ctrl, 8px);
  font-size: 12.5px;
  font-weight: 600;
}
.save-msg.ok {
  background: var(--success-soft, #e7f7ef);
  color: #047857;
}
.save-msg.err {
  background: var(--error-soft, #fdeceb);
  color: #b91c1c;
}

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
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: var(--ui-r-modal, 14px);
  width: 480px;
  max-width: calc(100vw - 24px);
  max-height: 80vh;
  overflow: auto;
  box-shadow: 0 16px 48px rgba(15, 23, 42, 0.22);
}
.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 13px 16px;
  border-bottom: 1px solid var(--line, #e7eaf0);
}
.modal-header h3 { margin: 0; font-size: 14px; font-weight: 700; color: var(--ink, #141a24); }
.modal-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  background: transparent;
  border: none;
  font-size: 15px;
  cursor: pointer;
  color: var(--ink-3, #6b7488);
}
.modal-close:hover {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink, #141a24);
}
.modal-content { padding: 16px; }
.modal-hint { font-size: 13px; color: var(--ink-3, #6b7488); line-height: 1.6; margin: 0; }

@media (max-width: 767px) {
  .ai-page { padding: 12px 12px 24px; }
  .info-grid { grid-template-columns: minmax(0, 1fr); }
  .actions,
  .actions-right { width: 100%; }
  .actions button { flex: 1 1 auto; }
}
:global([data-theme="dark"]) .ai-status-pill.is-on,
:global([data-theme="dark"]) .save-msg.ok { color: #86efac; }
:global([data-theme="dark"]) .btn-danger-ghost,
:global([data-theme="dark"]) .save-msg.err,
:global([data-theme="dark"]) .info-value.low-quota { color: #fca5a5; }
</style>
