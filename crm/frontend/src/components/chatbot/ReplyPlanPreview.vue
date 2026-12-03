<script setup lang="ts">
import type { ReplyPlan, ReplyTarget } from '@/api/chatbot';

defineProps<{ plan: ReplyPlan; targets?: ReplyTarget[] }>();
</script>
<template>
  <div class="cb-stack" data-test="plan-preview">
    <strong v-if="plan.messages.length">{{ plan.messages.length }} tin nhắn</strong>
    <strong v-else-if="plan.reaction">Chỉ thả cảm xúc</strong>
    <strong v-else>Không gửi thao tác nào</strong>
    <p v-for="(message, i) in plan.messages" :key="i" class="history-bubble cb-body">{{ message }}</p>
    <p v-if="plan.reaction" class="cb-body">
      {{ plan.reaction.kind === 'heart' ? '❤️' : '👍' }} ·
      {{
        targets?.find((target) => target.id === plan.reaction?.targetMessageId)?.text ??
        'Tin đích không còn khả dụng'
      }}
    </p>
  </div>
</template>
