/**
 * use-friend-socket.ts — Subscribe Socket.IO `friend:updated` events từ backend.
 *
 * Backend emit khi:
 *  - friend_event listener xử lý (state change từ Zalo realtime)
 *  - applyFriendAggregate (tin nhắn mới → đổi displayName/avatar/relationshipKind)
 *  - friend-sync-service diff-then-emit (cron 15min, on-connect, manual sync)
 *
 * FE consume:
 *  - FriendsView: mutate row in friendsDb cache → instant cell update
 *  - ContactsView: mutate row in friendshipCache[contactId] (chỉ khi đã expand)
 *
 * Lifecycle: caller pass handler vào onFriendUpdated, composable manage subscribe
 * + cleanup on unmount tránh leak. Multiple subscribers share 1 underlying socket
 * managed by the application.
 */
import { subscribeAppSocket, type AppSocketSubscription } from '@/api/socket';
import { onMounted, onUnmounted } from 'vue';

export interface FriendUpdatedPayload {
  friendId: string;
  contactId: string;
  zaloAccountId: string;
  /** Per-nick UID — FE phân biệt nhiều Friend rows cùng nick (per-account UID rule). */
  zaloUidInNick?: string;
  /** Subset fields đã đổi — merge vào row trong cache để live update. */
  patch: Record<string, unknown>;
}

export function useFriendSocket(handler: (payload: FriendUpdatedPayload) => void): void {
  const wrappedHandler = (payload: FriendUpdatedPayload) => {
    try {
      handler(payload);
    } catch (err) {
      console.error('[use-friend-socket] handler threw:', err);
    }
  };

  let subscription: AppSocketSubscription | undefined;
  onMounted(() => {
    subscription = subscribeAppSocket();
    subscription.on('friend:updated', wrappedHandler);
  });
  onUnmounted(() => subscription?.release());
}
