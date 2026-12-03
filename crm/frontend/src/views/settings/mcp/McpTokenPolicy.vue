<template>
  <section class="mcp-detail" aria-labelledby="mcp-token-policy-title">
    <h3 id="mcp-token-policy-title">Thời hạn token MCP</h3>
    <p v-if="loading" role="status">Đang tải chính sách token…</p>
    <div v-else-if="error" class="mcp-inline">
      <p role="alert">Không thể tải chính sách token.</p>
      <button type="button" @click="reload">Thử lại</button>
    </div>
    <template v-else-if="policy">
      <dl class="mcp-metadata">
        <div><dt>Thời hạn tối đa</dt><dd>{{ policy.maxTokenAgeDays }} ngày</dd></div>
        <div><dt>Token không hết hạn</dt><dd>{{ policy.allowNonExpiringTokens ? 'Được phép' : 'Đã tắt' }}</dd></div>
        <div><dt>Cập nhật gần nhất</dt><dd>{{ formatMcpTime(policy.updatedAt) }}</dd></div>
      </dl>
      <form v-if="canManage" id="mcp-token-policy-form" class="mcp-form" @submit.prevent="preview">
        <label for="mcp-token-max-age">Thời hạn tối đa (ngày)
          <input id="mcp-token-max-age" v-model.number="age" type="number" min="1" max="365" required :disabled="Boolean(busy)" />
        </label>
        <label for="mcp-token-unlimited" class="mcp-check">
          <input id="mcp-token-unlimited" v-model="unlimited" type="checkbox" :disabled="Boolean(busy)" />
          Cho phép token không hết hạn
        </label>
        <button type="submit" class="mcp-primary" :disabled="!validAge || !changed || Boolean(busy)">{{ busy === 'preview' ? 'Đang tính ảnh hưởng…' : 'Xem trước ảnh hưởng' }}</button>
      </form>
      <section v-if="review && canManage" ref="reviewPanel" class="mcp-message mcp-form mcp-token-review" tabindex="-1" aria-labelledby="mcp-token-impact-heading">
        <h4 id="mcp-token-impact-heading">Ảnh hưởng đến token đang dùng</h4>
        <ul class="mcp-item-results">
          <li>{{ review.impact.activeCount }} token còn hiệu lực về thời hạn</li>
          <li>{{ review.impact.shortenedCount }} token sẽ rút ngắn thời hạn</li>
          <li>{{ review.impact.revokedCount }} token sẽ bị thu hồi</li>
        </ul>
        <p v-if="review.impact.revokedCount" class="mcp-muted">Token bị thu hồi cần được cấp lại để ứng dụng tiếp tục truy cập.</p>
        <div class="mcp-inline">
          <button type="button" :class="review.impact.revokedCount > 0 ? 'mcp-danger' : 'mcp-primary'" :disabled="Boolean(busy)" @click="save">
            {{ busy === 'save' ? 'Đang cập nhật…' : 'Xác nhận cập nhật' }}
          </button>
          <button type="button" class="mcp-btn-ghost" :disabled="Boolean(busy)" @click="review = undefined">Hủy</button>
        </div>
      </section>
    </template>
    <p v-if="actionError" role="alert">{{ actionError }}</p>
    <p v-if="actionSuccess" role="status">{{ actionSuccess }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { mcpSettingsApi, type McpTokenPolicyChange, type McpTokenPolicyImpact } from '@/api/mcp-settings';
import { mcpErrorStatus, useMcpRead } from '@/composables/use-mcp-settings';
import { formatMcpTime } from './mcp-labels';

const props = defineProps<{ canManage: boolean; refreshKey: number }>();
const emit = defineEmits<{ updated: [] }>();
const { data: policy, error, loading, reload } = useMcpRead(() => props.refreshKey, (_, signal) => mcpSettingsApi.tokenPolicy(signal));
const age = ref<number | string>('');
const unlimited = ref(false);
const busy = ref<'preview' | 'save' | ''>('');
const review = shallowRef<{ input: McpTokenPolicyChange; impact: McpTokenPolicyImpact }>();
const reviewPanel = ref<HTMLElement>();
const actionError = ref('');
const actionSuccess = ref('');
const validAge = computed(() => typeof age.value === 'number' && Number.isInteger(age.value) && age.value >= 1 && age.value <= 365);
const changed = computed(() => policy.value && (age.value !== policy.value.maxTokenAgeDays || unlimited.value !== policy.value.allowNonExpiringTokens));
let mounted = true;
onScopeDispose(() => { mounted = false; });

watch(policy, current => {
  review.value = undefined;
  if (!current) return;
  age.value = current.maxTokenAgeDays;
  unlimited.value = current.allowNonExpiringTokens;
}, { immediate: true });
watch([age, unlimited], () => { review.value = undefined; }, { flush: 'sync' });

function currentInput(): McpTokenPolicyChange | undefined {
  if (!props.canManage || !policy.value || !validAge.value || typeof age.value !== 'number' || !changed.value) return;
  return { expectedVersion: policy.value.version, maxTokenAgeDays: age.value, allowNonExpiringTokens: unlimited.value };
}

function mutationFailed(error: unknown, action: 'preview' | 'save') {
  if (mcpErrorStatus(error) === 409) {
    actionError.value = 'Chính sách vừa thay đổi. Hãy kiểm tra chính sách mới và xem trước lại.';
    reload();
  } else if (action === 'preview') {
    actionError.value = 'Không thể tính ảnh hưởng đến token. Hãy thử lại.';
  } else {
    actionError.value = 'Không thể xác nhận kết quả cập nhật. Chính sách hiện tại đang được tải lại.';
    reload();
  }
}

async function preview() {
  const input = currentInput();
  if (!input || busy.value) return;
  busy.value = 'preview';
  actionError.value = '';
  actionSuccess.value = '';
  review.value = undefined;
  try {
    const impact = await mcpSettingsApi.previewTokenPolicy(input);
    if (mounted && matchesCurrent(input)) {
      review.value = { input, impact };
      void nextTick(() => reviewPanel.value?.focus());
    }
  } catch (error) {
    if (mounted) mutationFailed(error, 'preview');
  } finally {
    busy.value = '';
  }
}

function matchesCurrent(input: McpTokenPolicyChange) {
  const current = currentInput();
  return current?.expectedVersion === input.expectedVersion
    && current.maxTokenAgeDays === input.maxTokenAgeDays
    && current.allowNonExpiringTokens === input.allowNonExpiringTokens;
}

async function save() {
  const input = review.value?.input;
  if (busy.value || !input || !matchesCurrent(input)) return;
  busy.value = 'save';
  actionError.value = '';
  try {
    const updated = await mcpSettingsApi.changeTokenPolicy(input);
    if (!mounted) return;
    policy.value = updated;
    emit('updated');
    actionSuccess.value = `Đã cập nhật thời hạn. ${updated.shortenedCount} token đã rút ngắn thời hạn, ${updated.revokedCount} token đã bị thu hồi.`;
  } catch (error) {
    if (mounted) mutationFailed(error, 'save');
  } finally {
    review.value = undefined;
    busy.value = '';
  }
}
</script>
