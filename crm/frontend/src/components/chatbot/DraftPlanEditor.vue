<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  DraftReplyApproval, LegacyReplyPlan, OrderedReplyAction, OrderedReplyPlan, ReplyBehavior,
  ReplyMedia, ReplyPlan, ReplyTarget,
} from '@/api/chatbot';
import { defaultReplyBehavior } from '@/composables/chatbot-reply-behavior';
import ReplyPlanPreview from './ReplyPlanPreview.vue';

const props = defineProps<{
  saved: ReplyPlan;
  original?: ReplyPlan | null;
  targets: ReplyTarget[];
  behavior?: ReplyBehavior | null;
  mediaBase?: string;
  busy: boolean;
}>();
const emit = defineEmits<{ approve: [plan: DraftReplyApproval] }>();
const messages = ref([...props.saved.messages]);
const media = ref([...(props.saved.media ?? [])]);
const kind = ref<'' | 'heart' | 'like'>(props.saved.reaction?.kind ?? '');
const targetId = ref(props.saved.reaction?.targetMessageId ?? '');
const limit = computed(() => (props.behavior?.splitMode === 'contextual' ? props.behavior.maxMessages : 1));
const availableTargets = computed(() => props.targets.filter((target) => target.text !== null));
const savedOrdered = props.saved.version === 3 ? props.saved : undefined;
const orderedActions = ref(savedOrdered?.actions.map(action => ({ ...action })) ?? []);
const removedTextCount = ref(0);
const orderedPreview = computed<OrderedReplyPlan>(() => {
  const actions = orderedActions.value;
  const reaction = actions.find(action => action.type === 'reaction');
  return {
    version: 3,
    actions,
    ...(savedOrdered?.attachmentOnly && { attachmentOnly: true }),
    messages: actions.flatMap(action => action.type === 'text' ? [action.text] : []),
    reaction: reaction ? { kind: reaction.kind, targetMessageId: reaction.targetMessageId } : null,
    media: actions.flatMap(action => 'items' in action ? action.items : []),
  };
});
const preview = computed<LegacyReplyPlan>(() => ({
  version: props.saved.version === 2 ? 2 : 1,
  messages: [...messages.value],
  reaction: kind.value ? { kind: kind.value, targetMessageId: targetId.value } : null,
  ...(props.saved.version === 2 && { media: [...media.value] }),
}));
const invalid = computed(() => {
  const plan = savedOrdered ? orderedPreview.value : preview.value;
  if (!plan.messages.length && !plan.media?.length && plan.reaction && props.behavior?.allowClosingSilence === false)
    return 'Bot này cần ít nhất một tin nhắn khi thả cảm xúc.';
  if (plan.messages.some((text) => !text.trim())) return 'Nhập nội dung hoặc bỏ tin trống.';
  if (plan.messages.length > limit.value) return 'Số tin vượt giới hạn của bot.';
  if (plan.messages.some(text => text.includes('\0'))) return 'Gỡ ký tự rỗng khỏi nội dung tin.';
  if (plan.messages.join('\n').length > 10000) return 'Nội dung các tin vượt 10.000 ký tự.';
  if (plan.version === 3 && !(plan.attachmentOnly && !plan.messages.length)) {
    const explained = new Set(plan.actions.flatMap(action => action.type === 'text' ? action.relatedMedia ?? [] : []));
    if (plan.actions.some(action => 'items' in action && !explained.has(action.ref)))
      return 'Giữ ít nhất một lời nhắn đi kèm mỗi tư liệu, hoặc bỏ tư liệu.';
  }
  const aliases = [
    ...Object.values(defaultReplyBehavior().aliases),
    ...Object.values(props.behavior?.aliases || {}),
  ].map((alias) => alias.normalize('NFC').toLocaleLowerCase('vi'));
  if (
    plan.messages.some(
      (text) =>
        aliases.some((alias) => text.normalize('NFC').toLocaleLowerCase('vi').includes(alias)) ||
        /\{\{reply\./i.test(text),
    )
  )
    return 'Gỡ ký hiệu chỉ dẫn khỏi nội dung gửi khách.';
  if (
    plan.reaction &&
    (!props.behavior?.reactionsEnabled ||
      !availableTargets.value.some((target) => target.id === plan.reaction?.targetMessageId))
  )
    return 'Chọn tin khách còn khả dụng để thả cảm xúc.';
  return '';
});
function removeAction(action: OrderedReplyAction) {
  removedTextCount.value = 0;
  orderedActions.value = orderedActions.value.filter(candidate => {
    if (candidate.ref === action.ref) return false;
    if (candidate.type === 'text' && candidate.relatedMedia?.includes(action.ref)) {
      removedTextCount.value++;
      return false;
    }
    return true;
  });
}
function approveOrdered() {
  if (!savedOrdered || !orderedActions.value.length || invalid.value || props.busy) return;
  const original = props.original?.version === 3 ? props.original : savedOrdered;
  const originalText = new Map(original.actions.flatMap(action =>
    action.type === 'text' ? [[action.ref, action.text] as const] : []));
  emit('approve', {
    version: 3,
    actions: orderedActions.value.map(action => ({
      ref: action.ref,
      ...(action.type === 'text' && action.text !== originalText.get(action.ref) && { text: action.text }),
    })),
  });
}
function removeMedia(item: ReplyMedia) {
  media.value = media.value.filter(candidate =>
    item.requiredTogether && item.group ? candidate.group !== item.group : candidate !== item);
}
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
    <template v-if="savedOrdered">
      <strong>Xem trước khi gửi</strong>
      <ReplyPlanPreview :plan="orderedPreview" :targets :media-base="mediaBase" :saved-media-order="savedOrdered">
        <template #text="{ action }">
          <label>Nội dung tin
            <textarea data-test="draft-text" v-model="action.text" rows="2" :disabled="busy" />
          </label>
        </template>
        <template #controls="{ action }">
          <button type="button"
            :data-test="action.type === 'text' ? 'remove-message' : action.type === 'reaction' ? 'remove-reaction' : 'remove-media'"
            :disabled="busy" @click="removeAction(action)">
            {{ action.type === 'text' ? 'Bỏ tin' : action.type === 'reaction' ? 'Bỏ cảm xúc' : action.type === 'album' ? 'Bỏ cả album' : 'Bỏ tư liệu' }}
          </button>
        </template>
      </ReplyPlanPreview>
      <p v-if="removedTextCount" role="status" class="cb-muted">
        Đã bỏ {{ removedTextCount }} tin nhắn phụ thuộc vào tư liệu vừa bỏ.
      </p>
      <p v-if="invalid" role="alert" class="cb-error">{{ invalid }}</p>
      <div v-if="orderedActions.length">
        <button type="button" data-test="approve" class="primary" :disabled="busy || !!invalid" @click="approveOrdered">
          Duyệt gửi
        </button>
      </div>
      <p v-else class="cb-muted">Chọn “Bỏ nháp” để kết thúc lượt này.</p>
    </template>
    <template v-else>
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
      <div v-for="item in media" :key="item.id + '/' + item.assetId">
        <button type="button" data-test="remove-media" :disabled="busy" @click="removeMedia(item)">
          {{ item.requiredTogether ? 'Bỏ bộ chứa' : 'Bỏ' }} {{ item.name }}
        </button>
      </div>
      <strong>Xem trước khi gửi</strong>
      <ReplyPlanPreview :plan="preview" :targets />
      <p v-if="invalid" role="alert" class="cb-error">{{ invalid }}</p>
      <div v-if="messages.length || kind || media.length">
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
    </template>
  </div>
</template>
