/**
 * use-muc-tieu-socket.ts — Sprint v3 Tuần 3 Row 2.2 (2026-06-03)
 *
 * Subscribe Socket.IO event `friend-invite:claimed` để Mục tiêu Detail dashboard
 * surface UI realtime "KH X → nick Y đang xử lý" — sale KHÔNG nhìn nhầm nick khác
 * chiếm trùng.
 *
 * Backend emit ở `nick-worker.ts:794` org-scoped sau khi nick claim entry và
 * gửi friend-request thành công (Phase 3 success).
 *
 * FE consume: MucTieuDetailView.vue gọi useMucTieuSocket(handler), filter
 * payload.triggerId === currentTriggerId trong handler để bỏ qua mục tiêu khác.
 *
 * Shares the application socket with the other realtime consumers.
 */
import { subscribeAppSocket, type AppSocketSubscription } from '@/api/socket';
import { onMounted, onUnmounted } from 'vue';

export interface FriendInviteClaimedPayload {
  entryId: string;
  contactId: string;
  contactName: string;
  nickId: string;
  nickName: string;
  claimedAt: string; // ISO 8601
  triggerId: string;
  rowIndex: number;
}

export function useMucTieuSocket(handler: (payload: FriendInviteClaimedPayload) => void): void {
  const wrappedHandler = (payload: FriendInviteClaimedPayload) => {
    try {
      handler(payload);
    } catch (err) {
      console.error('[use-muc-tieu-socket] handler threw:', err);
    }
  };

  let subscription: AppSocketSubscription | undefined;
  onMounted(() => {
    subscription = subscribeAppSocket();
    subscription.on('friend-invite:claimed', wrappedHandler);
  });
  onUnmounted(() => subscription?.release());
}
