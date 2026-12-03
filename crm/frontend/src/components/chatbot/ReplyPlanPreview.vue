<script setup lang="ts">
import { computed } from 'vue';
import type { OrderedReplyPlan, ReplyPlan, ReplyTarget } from '@/api/chatbot';
import MediaReplyThumbnail from './MediaReplyThumbnail.vue';

const props = defineProps<{
  plan: ReplyPlan;
  targets?: ReplyTarget[];
  mediaBase?: string;
  // Draft editing can hide a step. Preview links still refer to the saved plan.
  savedMediaOrder?: OrderedReplyPlan;
}>();
const ordered = computed(() => props.plan.version === 3 ? props.plan.actions : []);
const mediaDetails = computed(() => {
  let start = 0;
  const result = new Map<string, { start: number; label: string }>();
  for (const action of props.savedMediaOrder?.actions ?? ordered.value) {
    if ('items' in action) {
      result.set(action.ref, { start, label: action.items.map(item => item.name).join(', ') });
      start += action.items.length;
    }
  }
  return result;
});
const mediaLabels = { image: 'Ảnh', album: 'Album', file: 'Tệp' };
function targetText(id: string) {
  return props.targets?.find(target => target.id === id)?.text ?? 'Tin đích không còn khả dụng';
}
</script>
<template>
  <div class="cb-stack" data-test="plan-preview">
    <template v-if="plan.version === 3">
      <strong v-if="!ordered.length">Không gửi thao tác nào</strong>
      <ol v-else class="cb-stack ordered-plan" aria-label="Thứ tự gửi">
        <li v-for="action in ordered" :key="action.ref" :data-step-ref="action.ref">
          <template v-if="action.type === 'text'">
            <slot name="text" :action>
              <p class="history-bubble cb-body">{{ action.text }}</p>
            </slot>
            <p v-if="action.relatedMedia?.length" class="cb-muted">
              {{ action.afterDelivery ? 'Lời nhắn sau tư liệu' : 'Lời nhắn kèm tư liệu' }} ·
              {{ action.relatedMedia.map(ref => mediaDetails.get(ref)?.label).filter(Boolean).join(', ') }}
            </p>
          </template>
          <template v-else-if="action.type === 'reaction'">
            <p class="cb-body">{{ action.kind === 'heart' ? '❤️' : '👍' }} · {{ targetText(action.targetMessageId) }}</p>
          </template>
          <template v-else>
            <strong>{{ mediaLabels[action.type] }}</strong>
            <ul>
              <li v-for="(item, index) in action.items" :key="item.id + '/' + item.assetId">
                {{ item.name }}
                <MediaReplyThumbnail v-if="item.previewPath || (mediaBase && mediaDetails.has(action.ref))"
                  :path="item.previewPath ?? mediaBase + '/' + (mediaDetails.get(action.ref)!.start + index)"
                  :kind="item.kind" :name="item.name" />
              </li>
            </ul>
          </template>
          <slot name="controls" :action />
        </li>
      </ol>
    </template>
    <template v-else>
      <strong v-if="plan.messages.length">{{ plan.messages.length }} tin nhắn</strong>
      <strong v-else-if="plan.media?.length">{{ plan.media.length }} tư liệu</strong>
      <strong v-else-if="plan.reaction">Chỉ thả cảm xúc</strong>
      <strong v-else>Không gửi thao tác nào</strong>
      <p v-for="(message, i) in plan.messages" :key="i" class="history-bubble cb-body">{{ message }}</p>
      <ol v-if="plan.media?.length">
        <li v-for="(item, index) in plan.media" :key="item.id + '/' + item.assetId">
          {{ item.kind === 'image' ? 'Ảnh' : 'Tệp' }} · {{ item.name }}
          <MediaReplyThumbnail v-if="item.previewPath || mediaBase" :path="item.previewPath ?? mediaBase + '/' + index"
            :kind="item.kind" :name="item.name" />
        </li>
      </ol>
      <p v-if="plan.reaction" class="cb-body">
        {{ plan.reaction.kind === 'heart' ? '❤️' : '👍' }} ·
        {{ targetText(plan.reaction.targetMessageId) }}
      </p>
    </template>
  </div>
</template>

<style scoped>
.ordered-plan { margin: 0; padding-inline-start: 1.5rem; }
.ordered-plan > li > ul { margin-block: 0.25rem; padding-inline-start: 1.25rem; }
</style>
