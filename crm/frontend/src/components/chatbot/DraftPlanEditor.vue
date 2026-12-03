<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ReplyBehavior, ReplyPlan, ReplyTarget } from '@/api/chatbot';
import { defaultReplyBehavior } from '@/composables/chatbot-reply-behavior';
import ReplyPlanPreview from './ReplyPlanPreview.vue';

const props = defineProps<{
  saved: ReplyPlan;
  original?: ReplyPlan | null;
  targets: ReplyTarget[];
  behavior?: ReplyBehavior | null;
  busy: boolean;
}>();
const emit = defineEmits<{ approve: [plan: ReplyPlan] }>();
const messages = ref([...props.saved.messages]);
const kind = ref<'' | 'heart' | 'like'>(props.saved.reaction?.kind ?? '');
const targetId = ref(props.saved.reaction?.targetMessageId ?? '');
const limit = computed(() => (props.behavior?.splitMode === 'contextual' ? props.behavior.maxMessages : 1));
const availableTargets = computed(() => props.targets.filter((target) => target.text !== null));
const preview = computed<ReplyPlan>(() => ({
  version: 1,
  messages: [...messages.value],
  reaction: kind.value ? { kind: kind.value, targetMessageId: targetId.value } : null,
}));
const invalid = computed(() => {
  if (!messages.value.length && kind.value && props.behavior?.allowClosingSilence === false)
    return 'Bot này cần ít nhất một tin nhắn khi thả cảm xúc.';
  if (messages.value.some((text) => !text.trim())) return 'Nhập nội dung hoặc bỏ tin trống.';
  if (messages.value.length > limit.value) return 'Số tin vượt giới hạn của bot.';
  if (preview.value.messages.some(text => text.includes('\0'))) return 'Gỡ ký tự rỗng khỏi nội dung tin.';
  if (preview.value.messages.join('\n').length > 10000) return 'Nội dung các tin vượt 10.000 ký tự.';
  const aliases = [
    ...Object.values(defaultReplyBehavior().aliases),
    ...Object.values(props.behavior?.aliases || {}),
  ].map((alias) => alias.normalize('NFC').toLocaleLowerCase('vi'));
  if (
    preview.value.messages.some(
      (text) =>
        aliases.some((alias) => text.normalize('NFC').toLocaleLowerCase('vi').includes(alias)) ||
        /\{\{reply\./i.test(text),
    )
  )
    return 'Gỡ ký hiệu chỉ dẫn khỏi nội dung gửi khách.';
  if (
    kind.value &&
    (!props.behavior?.reactionsEnabled ||
      !availableTargets.value.some((target) => target.id === targetId.value))
  )
    return 'Chọn tin khách còn khả dụng để thả cảm xúc.';
  return '';
});
function chooseKind(value: '' | 'heart' | 'like') {
  kind.value = value;
  if (value && !targetId.value && availableTargets.value.length === 1)
    targetId.value = availableTargets.value[0].id;
}
</script>
<template>
  <div class="cb-stack">
    <details v-if="original">
      <summary>Đề xuất ban đầu</summary>
      <ReplyPlanPreview :plan="original" :targets />
    </details>
    <div v-for="(_, i) in messages" :key="i" class="cb-fields">
      <label
        >Tin {{ i + 1 }}
        <textarea
          data-test="draft-text"
          :aria-label="messages.length === 1 ? 'Nội dung nháp cần duyệt' : 'Nội dung tin ' + (i + 1)"
          v-model="messages[i]"
          rows="2"
          :disabled="busy"
        />
      </label>
      <button type="button" data-test="remove-message" :disabled="busy" @click="messages.splice(i, 1)">
        Bỏ tin {{ i + 1 }}
      </button>
    </div>
    <div>
      <button
        type="button"
        data-test="add-message"
        :disabled="busy || messages.length >= limit"
        @click="messages.push('')"
      >
        Thêm tin
      </button>
    </div>
    <label v-if="behavior?.reactionsEnabled || kind"
      >Cảm xúc
      <select
        name="reaction-kind"
        :value="kind"
        :disabled="busy"
        @change="chooseKind(($event.target as HTMLSelectElement).value as typeof kind)"
      >
        <option value="">Không thả cảm xúc</option>
        <option value="heart">❤️ Tim</option>
        <option value="like">👍 Thích</option>
      </select>
    </label>
    <label v-if="kind"
      >Tin khách nhận cảm xúc
      <select name="reaction-target" v-model="targetId" :disabled="busy">
        <option value="">Chọn tin khách</option>
        <option v-for="(target, i) in availableTargets" :key="target.id" :value="target.id">
          {{ i + 1 }} · {{ target.text }}
        </option>
      </select>
    </label>
    <strong>Xem trước khi gửi</strong>
    <ReplyPlanPreview :plan="preview" :targets />
    <p v-if="invalid" role="alert" class="cb-error">{{ invalid }}</p>
    <div v-if="messages.length || kind">
      <button
        type="button"
        data-test="approve"
        class="primary"
        :disabled="busy || !!invalid"
        @click="emit('approve', preview)"
      >
        Duyệt gửi
      </button>
    </div>
    <p v-else class="cb-muted">Chọn “Bỏ nháp” để kết thúc lượt này.</p>
  </div>
</template>
