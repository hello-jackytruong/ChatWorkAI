<script setup lang="ts">
import { computed } from 'vue';
import { dateLabel, stateNames, type Run } from '@/api/chatbot';

const props = defineProps<{ run: Run; compact?: boolean }>();
const packets = computed(() => {
  const groups = new Map<string, NonNullable<Run['deliveries']>>();
  for (const delivery of props.run.deliveries ?? []) {
    const kind = delivery.kind ?? 'reply';
    if (!groups.has(kind)) groups.set(kind, []);
    groups.get(kind)!.push(delivery);
  }
  return Array.from(groups, ([kind, rows]) => {
    const messages = rows.filter((d) => d.actionType !== 'reaction');
    return {
      kind,
      rows: rows.sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
      total: messages.length,
      sent: messages.filter((d) => ['accepted', 'delivered', 'read'].includes(d.status)).length,
    };
  });
});
</script>
<template>
  <section v-for="packet in packets" :key="packet.kind" class="cb-stack" aria-label="Giao nhận">
    <strong
      >{{
        packet.kind === 'staff_reply'
          ? 'Lời nhân viên'
          : packet.kind === 'staff_notice'
            ? 'Thông báo nhân viên'
            : 'Giao nhận'
      }}
      · {{ packet.total ? 'Đã gửi ' + packet.sent + '/' + packet.total + ' tin' : 'Chỉ thả cảm xúc' }}</strong
    >
    <article v-for="(d, i) in packet.rows" :key="i" data-test="delivery">
      <template v-if="d.actionType === 'reaction'">
        <span v-if="run.evidenceAvailable !== false && d.targetMessageId" class="cb-body">
          {{ d.reactionKind === 'heart' ? '❤️' : d.reactionKind === 'like' ? '👍' : 'Cảm xúc' }}
          ·
          {{
            d.targetText ??
            run.inputs?.find((input) => input.id === d.targetMessageId)?.content ??
            'Tin đích không còn khả dụng'
          }}
        </span>
        <span v-else>Cảm xúc · Tin đích không còn khả dụng</span>
      </template>
      <template v-else-if="d.actionType === 'image_album' || d.actionType === 'file'">
        <span>{{ d.actionType === 'file' ? 'Tệp' : 'Ảnh / album' }}</span>
        <p v-if="d.media" class="cb-muted">Zalo đã xác nhận {{ d.media.confirmed }}/{{ d.media.expected }} mục</p>
        <p v-if="d.media?.delivered || d.media?.read" class="cb-muted">Đã giao {{ d.media.delivered }} · Đã đọc {{ d.media.read }}</p>
        <ul v-if="run.evidenceAvailable !== false && d.media?.names?.length">
          <li v-for="(name, index) in d.media.names" :key="index">{{ name }}</li>
        </ul>
      </template>
      <template v-else>
        <span>Tin {{ i + 1 }}</span>
        <p class="history-bubble cb-body">
          {{ run.evidenceAvailable !== false && d.text != null ? d.text : 'Nội dung không còn khả dụng' }}
        </p>
      </template>
      <strong> · {{ stateNames[d.status] || d.status }}</strong>
      <template v-if="!compact && d.actionType !== 'reaction'">
        <p v-if="d.remoteId || d.messageId" class="cb-muted">
          ID Zalo · {{ d.remoteId || 'Chưa có' }} · ID tin CRM · {{ d.messageId || 'Chưa có' }}
        </p>
        <p v-if="d.deliveredAt || d.readAt" class="cb-muted">
          Giao · {{ dateLabel(d.deliveredAt) || 'Chưa có xác nhận' }} · Đọc ·
          {{ dateLabel(d.readAt) || 'Chưa có xác nhận' }}
        </p>
      </template>
    </article>
  </section>
</template>
