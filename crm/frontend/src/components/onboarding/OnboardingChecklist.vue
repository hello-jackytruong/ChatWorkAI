<!--
  OnboardingChecklist — Phase Onboarding v1 2026-05-24 (redesign 2026-05-24).

  Clean Linear-inspired design. Single card thay cho 2 element trước (banner + checklist).
  Progress ring 56px thay progress bar. Calm blue accent thay yellow warning.

  Spec: docs/DESIGN-ONBOARDING-V1.md
  Mockup: docs/designs/dashboard-onboarding-redesign-20260524.html
-->
<template>
  <div v-if="visible" class="ob-card" :class="{ 'is-complete': state.percent === 100 }">
    <!-- ─── Header: Progress ring + Greeting + Dismiss ─── -->
    <header class="ob-header">
      <div class="ob-progress" role="progressbar" :aria-valuenow="state.percent" aria-valuemin="0" aria-valuemax="100">
        <svg viewBox="0 0 56 56">
          <circle class="ob-progress-track" cx="28" cy="28" r="24" />
          <circle
            class="ob-progress-fill"
            cx="28" cy="28" r="24"
            :stroke-dasharray="circumference"
            :stroke-dashoffset="dashOffset"
          />
        </svg>
        <span class="ob-progress-label">{{ state.completedCount }}/{{ state.totalCount }}</span>
      </div>

      <div class="ob-headline">
        <h2 class="ob-greeting">
          <template v-if="state.percent === 100">
            🎉 <strong>Setup hoàn tất!</strong> CRM sẵn sàng dùng.
          </template>
          <template v-else-if="state.completedCount === state.totalCount - 1">
            <strong>Gần xong rồi!</strong> Chỉ còn 1 bước cuối.
          </template>
          <template v-else>
            Chào <strong>{{ greetingName }}</strong>, còn {{ remainingCount }} bước nữa thôi.
          </template>
        </h2>
        <p class="ob-sub">{{ subText }}</p>
      </div>

      <button
        v-if="state.canDismiss && state.percent < 100"
        class="ob-dismiss"
        aria-label="Ẩn checklist"
        :disabled="dismissing"
        @click="onDismiss"
      >
        Ẩn
      </button>
    </header>

    <!-- ─── Steps list ─── -->
    <ul class="ob-steps">
      <li
        v-for="(step, idx) in state.steps"
        :key="step.step"
        class="ob-step"
        :class="{
          'is-done': step.completed && !step.skipped,
          'is-skipped': step.skipped,
          'is-pending': !step.completed && step.step === firstPendingStep,
          'is-optional': step.step === 'pin',
        }"
      >
        <div class="ob-marker" aria-hidden="true">
          <template v-if="step.completed && !step.skipped">✓</template>
          <template v-else-if="step.skipped">⊘</template>
          <template v-else>{{ idx + 1 }}</template>
        </div>
        <div class="ob-body">
          <h3 class="ob-title">
            {{ stepTitle(step.step) }}
            <span v-if="step.step === 'pin' && !step.completed" class="ob-tag">Tuỳ chọn</span>
            <span v-if="step.skipped" class="ob-tag">Đã bỏ qua</span>
          </h3>
          <p class="ob-detail">{{ step.detail }}</p>
        </div>
        <div class="ob-action">
          <template v-if="step.completed && !step.skipped">
            <span class="ob-done-label">Hoàn tất</span>
          </template>
          <template v-else-if="step.skipped">
            <span class="ob-skipped-label">Đã bỏ qua</span>
          </template>
          <template v-else>
            <button
              v-if="step.step === 'pin'"
              class="ob-btn-ghost"
              :disabled="skippingPin"
              @click="onSkipPin"
            >Bỏ qua</button>
            <button class="ob-btn" @click="onGoStep(step.step)">
              {{ ctaLabel(step.step) }}
            </button>
          </template>
        </div>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '@/api/index';
import { useAuthStore } from '@/stores/auth';

interface StepStatus {
  // 2026-06-09 (Anh chốt): gỡ 'internal_contact' — onboarding còn 3 bước.
  step: 'change_password' | 'connect_nick' | 'pin';
  completed: boolean;
  completedAt: string | null;
  skipped: boolean;
  detail?: string;
}
interface OnboardingState {
  steps: StepStatus[];
  completedCount: number;
  totalCount: number;
  percent: number;
  dismissed: boolean;
  dismissedAt: string | null;
  canDismiss: boolean;
}

const router = useRouter();
const auth = useAuthStore();
const state = ref<OnboardingState>({
  steps: [],
  completedCount: 0,
  totalCount: 4,
  percent: 0,
  dismissed: false,
  dismissedAt: null,
  canDismiss: false,
});
const skippingPin = ref(false);
const dismissing = ref(false);
const loaded = ref(false);

// Progress ring math — r=24 → circumference = 2πr ≈ 150.8
const circumference = 2 * Math.PI * 24;
const dashOffset = computed(() => circumference * (1 - state.value.percent / 100));

const visible = computed(() => {
  if (!loaded.value) return false;
  if (state.value.totalCount === 0) return false;
  if (state.value.percent === 100) return false; // Mini indicator handle
  if (state.value.dismissed) return false;
  return true;
});

const greetingName = computed(() => {
  const full = auth.user?.fullName || '';
  const parts = full.trim().split(/\s+/);
  // Lấy first name (chữ cuối trong tên tiếng Việt) — vd "Nguyễn Văn Đức" → "Đức"
  return parts[parts.length - 1] || 'bạn';
});

const remainingCount = computed(() => state.value.totalCount - state.value.completedCount);

const subText = computed(() => {
  if (state.value.percent === 100) {
    return 'Checklist sẽ tự ẩn. Bạn có thể xem lại ở góc phải dưới bất cứ lúc nào.';
  }
  if (state.value.completedCount === state.value.totalCount - 1) {
    const last = state.value.steps.find((s) => !s.completed);
    if (last?.step === 'pin') return 'Đặt PIN bảo mật là tuỳ chọn — bạn có thể bỏ qua nếu không cần.';
  }
  return 'Hoàn tất để nhận thông báo khách hàng, lịch hẹn, daily KPI tự động vào Zalo.';
});

const firstPendingStep = computed(() => {
  const pending = state.value.steps.find((s) => !s.completed && !s.skipped);
  return pending?.step;
});

function stepTitle(step: string): string {
  return ({
    change_password: 'Đổi mật khẩu',
    connect_nick: 'Kết nối nick Zalo',
    pin: 'Đặt PIN bảo mật',
  } as Record<string, string>)[step] || step;
}

function ctaLabel(step: string): string {
  return ({
    connect_nick: 'Kết nối ngay',
    pin: 'Setup',
  } as Record<string, string>)[step] || 'Thiết lập';
}

async function fetchState() {
  try {
    const { data } = await api.get('/me/onboarding');
    state.value = data;
  } catch (err) {
    console.warn('[onboarding-checklist] fetch failed:', err);
  } finally {
    loaded.value = true;
  }
}

function onGoStep(step: string) {
  if (step === 'change_password') return;
  if (step === 'connect_nick') {
    router.push('/settings/channels/zalo');
    return;
  }
  if (step === 'pin') {
    router.push('/settings/privacy');
    return;
  }
}

async function onSkipPin() {
  skippingPin.value = true;
  try {
    await api.post('/me/onboarding/skip-step', { step: 'pin' });
    await fetchState();
  } finally {
    skippingPin.value = false;
  }
}

async function onDismiss() {
  dismissing.value = true;
  try {
    await api.post('/me/onboarding/dismiss');
    state.value.dismissed = true;
  } finally {
    dismissing.value = false;
  }
}

onMounted(fetchState);

defineExpose({ fetchState });
</script>

<style scoped>
/* Calm palette — không còn warning yellow */
.ob-card {
  background: var(--surface, #FFFFFF);
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 14px;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
  overflow: hidden;
  margin-bottom: 24px;
}

/* ─── Header ─── */
.ob-header {
  display: flex;
  align-items: center;
  gap: 20px;
  padding: 20px 24px;
  border-bottom: 1px solid var(--line, #e7eaf0);
}

.ob-progress {
  width: 56px;
  height: 56px;
  flex-shrink: 0;
  position: relative;
}
.ob-progress svg {
  width: 100%;
  height: 100%;
  transform: rotate(-90deg);
}
.ob-progress-track {
  fill: none;
  stroke: var(--line, #e7eaf0);
  stroke-width: 5;
}
.ob-progress-fill {
  fill: none;
  stroke: var(--brand, #1786be);
  stroke-width: 5;
  stroke-linecap: round;
  transition: stroke-dashoffset 0.6s ease;
}
.ob-progress-label {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 13px;
  color: var(--ink, #141a24);
}

.ob-headline {
  flex: 1;
  min-width: 0;
}
.ob-greeting {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink, #141a24);
  line-height: 1.4;
}
.ob-greeting strong { color: var(--brand, #1786be); font-weight: 700; }
.ob-sub {
  margin: 3px 0 0;
  font-size: 13px;
  color: var(--ink-2, #475066);
}

.ob-dismiss {
  background: transparent;
  border: none;
  color: var(--ink-3, #6b7488);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  padding: 6px 10px;
  border-radius: 6px;
  font-family: inherit;
  transition: background 0.15s, color 0.15s;
}
.ob-dismiss:hover:not(:disabled) { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }
.ob-dismiss:disabled { opacity: 0.4; cursor: not-allowed; }

/* ─── Steps ─── */
.ob-steps {
  list-style: none;
  padding: 6px 0;
  margin: 0;
}
.ob-step {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 24px;
  border-left: 3px solid transparent;
  transition: background 0.15s;
}
.ob-step + .ob-step { border-top: 1px solid var(--line-2, #eef1f6); }
.ob-step:hover { background: var(--surface-2, #f7f9fc); }
.ob-step.is-done { background: var(--surface-2, #f7f9fc); }
.ob-step.is-pending { border-left-color: var(--brand, #1786be); }
.ob-step.is-skipped { opacity: 0.65; }

.ob-marker {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 12px;
  border: 1.5px solid var(--line, #e7eaf0);
  color: var(--ink-3, #6b7488);
  background: var(--surface, #FFFFFF);
}
.ob-step.is-done .ob-marker {
  border-color: var(--success, #12b76a);
  background: var(--success, #12b76a);
  color: white;
}
.ob-step.is-pending .ob-marker {
  border-color: var(--brand, #1786be);
  color: var(--brand, #1786be);
  background: var(--brand-soft, #e4f1f8);
}
.ob-step.is-optional .ob-marker {
  border-style: dashed;
}
.ob-step.is-skipped .ob-marker {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink-3, #6b7488);
  border-color: var(--line, #e7eaf0);
}

.ob-body { flex: 1; min-width: 0; }
.ob-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink, #141a24);
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ob-step.is-done .ob-title { color: var(--ink-2, #475066); }
.ob-step.is-skipped .ob-title { color: var(--ink-3, #6b7488); }

.ob-tag {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink-3, #6b7488);
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 9999px;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

.ob-detail {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: var(--ink-2, #475066);
  line-height: 1.5;
}

.ob-action {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.ob-btn {
  background: var(--brand, #1786be);
  color: white;
  border: none;
  padding: 7px 14px;
  border-radius: 8px;
  font-weight: 600;
  font-size: 12.5px;
  cursor: pointer;
  font-family: inherit;
  white-space: nowrap;
  transition: background 0.15s, transform 0.1s;
}
.ob-btn:hover { background: var(--brand-600, #0f6fa0); }
.ob-btn:active { transform: translateY(1px); }

.ob-btn-ghost {
  background: transparent;
  color: var(--ink-3, #6b7488);
  border: none;
  padding: 7px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
  border-radius: 7px;
  transition: background 0.15s, color 0.15s;
}
.ob-btn-ghost:hover:not(:disabled) { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }
.ob-btn-ghost:disabled { opacity: 0.5; cursor: not-allowed; }

.ob-done-label {
  color: #047857;
  font-size: 12px;
  font-weight: 600;
  background: var(--success-soft, #e7f7ef);
  padding: 4px 10px;
  border-radius: 9999px;
}

.ob-skipped-label {
  color: var(--ink-3, #6b7488);
  font-size: 12px;
  font-style: italic;
  padding: 4px 10px;
}

/* ─── Complete state — subtle green gradient ─── */
.ob-card.is-complete {
  background: var(--success-soft, #e7f7ef);
  border-color: color-mix(in srgb, var(--success, #12b76a) 35%, var(--line, #e7eaf0));
}
.ob-card.is-complete .ob-greeting strong { color: #047857; }
.ob-card.is-complete .ob-progress-fill { stroke: var(--success, #12b76a); }
.ob-card.is-complete .ob-progress-label { color: #047857; }
:global([data-theme="dark"]) .ob-done-label,
:global([data-theme="dark"]) .ob-card.is-complete .ob-greeting strong,
:global([data-theme="dark"]) .ob-card.is-complete .ob-progress-label {
  color: #86efac;
}

/* ─── Responsive ─── */
@media (max-width: 640px) {
  .ob-header { flex-wrap: wrap; gap: 12px; padding: 16px 18px; }
  .ob-step { padding: 12px 18px; flex-wrap: wrap; }
  .ob-action { width: 100%; justify-content: flex-end; margin-top: 4px; }
}
</style>
