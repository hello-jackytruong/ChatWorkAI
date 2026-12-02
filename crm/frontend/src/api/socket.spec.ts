// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { io } from 'socket.io-client';
import { ensureFreshToken, clearAuthAndRedirect, isRejectedRefresh } from '@/api/index';
import { closeAppSocket, reconnectAppSocket, subscribeAppSocket } from './socket';

vi.mock('@/api/index', () => ({
  ensureFreshToken: vi.fn().mockResolvedValue('fresh-token'),
  clearAuthAndRedirect: vi.fn(),
  isRejectedRefresh: vi.fn().mockReturnValue(false),
}));

vi.mock('socket.io-client', () => ({
  io: vi.fn(({ auth }) => {
    const handlers = new Map<string, Set<(...args: any[]) => void>>();
    return {
      connected: false,
      active: false,
      sendBuffer: [],
      on(event: string, handler: (...args: any[]) => void) {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)?.add(handler);
      },
      off(event: string, handler: (...args: any[]) => void) {
        handlers.get(event)?.delete(handler);
      },
      removeAllListeners() { handlers.clear(); },
      connect: vi.fn(function (this: { active: boolean }) {
        this.active = true;
        auth(() => {});
      }),
      disconnect: vi.fn(function (this: { active: boolean; connected: boolean }) {
        this.active = false;
        this.connected = false;
      }),
      dispatch(event: string, ...args: unknown[]) {
        this.connected = event === 'connect' || (event !== 'disconnect' && this.connected);
        if (event === 'disconnect') this.active = false;
        for (const handler of handlers.get(event) ?? []) handler(...args);
      },
    };
  }),
}));

function dispatch(socket: unknown, event: string, ...args: unknown[]) {
  (socket as { dispatch: (event: string, ...args: unknown[]) => void }).dispatch(event, ...args);
}

beforeEach(() => {
  const tokens = new Map([['token', 'token'], ['refreshToken', 'refresh-token']]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => tokens.get(key) ?? null });
  vi.clearAllMocks();
});

afterEach(() => {
  closeAppSocket();
  vi.unstubAllGlobals();
});

describe('shared app socket', () => {
  it('delivers each stream once and keeps other consumers connected when Chat unmounts', async () => {
    const chat = subscribeAppSocket();
    const presence = subscribeAppSocket();
    const friend = subscribeAppSocket();
    const message = vi.fn();
    const online = vi.fn();
    const updated = vi.fn();
    chat.on('chat:message', message);
    presence.on('friend:presence', online);
    friend.on('friend:updated', updated);

    expect(io).toHaveBeenCalledTimes(1);
    expect(chat.socket).toBe(presence.socket);
    expect(chat.socket).toBe(friend.socket);
    dispatch(chat.socket, 'connect');
    dispatch(chat.socket, 'chat:message', 'first');
    dispatch(chat.socket, 'friend:presence', 'online');
    dispatch(chat.socket, 'friend:updated', 'stage');
    expect(message.mock.calls).toEqual([['first']]);
    expect(online.mock.calls).toEqual([['online']]);
    expect(updated.mock.calls).toEqual([['stage']]);

    chat.release();
    chat.release();
    const nextChat = subscribeAppSocket();
    const nextMessage = vi.fn();
    nextChat.on('chat:message', nextMessage);
    dispatch(friend.socket, 'friend:updated', 'tag');
    dispatch(friend.socket, 'chat:message', 'second');
    expect(updated.mock.calls).toEqual([['stage'], ['tag']]);
    expect(message.mock.calls).toEqual([['first']]);
    expect(nextMessage.mock.calls).toEqual([['second']]);
    expect(friend.socket.disconnect).not.toHaveBeenCalled();
    expect(io).toHaveBeenCalledTimes(1);

    presence.release();
    friend.release();
    nextChat.release();
    const nextView = subscribeAppSocket();
    await Promise.resolve();
    expect(nextView.socket).toBe(friend.socket);
    expect(friend.socket.disconnect).not.toHaveBeenCalled();

    nextView.release();
    await Promise.resolve();
    expect(friend.socket.disconnect).toHaveBeenCalledTimes(1);
  });

  it('refreshes only once and restores each active consumer after a server disconnect', async () => {
    const chatBackfill = vi.fn();
    const accountRejoin = vi.fn();
    const chat = subscribeAppSocket({ onReconnect: chatBackfill });
    const account = subscribeAppSocket({ onReconnect: accountRejoin });
    dispatch(chat.socket, 'connect');
    expect(chatBackfill).not.toHaveBeenCalled();
    dispatch(chat.socket, 'disconnect', 'io server disconnect');
    dispatch(chat.socket, 'connect_error', new Error('token_expired'));
    await vi.waitFor(() => expect(chat.socket.connect).toHaveBeenCalledTimes(2));
    expect(ensureFreshToken).toHaveBeenCalledTimes(1);
    dispatch(chat.socket, 'connect');
    expect(chatBackfill).toHaveBeenCalledTimes(1);
    expect(accountRejoin).toHaveBeenCalledTimes(1);

    account.release();
    dispatch(chat.socket, 'disconnect', 'transport close');
    dispatch(chat.socket, 'connect');
    expect(chatBackfill).toHaveBeenCalledTimes(2);
    expect(accountRejoin).toHaveBeenCalledTimes(1);
  });

  it('reconnects with the new privacy cookie and retains current consumers', () => {
    const backfill = vi.fn();
    const chat = subscribeAppSocket({ onReconnect: backfill });
    dispatch(chat.socket, 'connect');
    chat.socket.sendBuffer.push({ type: 2, nsp: '/', data: ['chat:typing'] });
    reconnectAppSocket();
    expect(chat.socket.disconnect).toHaveBeenCalledTimes(1);
    expect(chat.socket.connect).toHaveBeenCalledTimes(2);
    expect(chat.socket.sendBuffer).toHaveLength(0);
    dispatch(chat.socket, 'connect');
    expect(backfill).toHaveBeenCalledTimes(1);
  });

  it('delivers shared events even when another consumer throws', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = subscribeAppSocket();
      const second = subscribeAppSocket();
      first.on('friend:updated', () => { throw new Error('render failure'); });
      const receive = vi.fn();
      second.on('friend:updated', receive);
      dispatch(first.socket, 'friend:updated', 'changed');
      expect(receive.mock.calls).toEqual([['changed']]);
    } finally {
      log.mockRestore();
    }
  });

  it('retries a temporary token refresh failure without closing the session', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(ensureFreshToken).mockRejectedValueOnce(new Error('network offline'));
      const chat = subscribeAppSocket();
      dispatch(chat.socket, 'connect');
      dispatch(chat.socket, 'disconnect', 'io server disconnect');
      await vi.advanceTimersByTimeAsync(1000);
      expect(ensureFreshToken).toHaveBeenCalledTimes(2);
      expect(chat.socket.connect).toHaveBeenCalledTimes(2);
      expect(clearAuthAndRedirect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the session if the refresh token has been rejected', async () => {
    vi.mocked(ensureFreshToken).mockRejectedValueOnce(new Error('expired refresh token'));
    vi.mocked(isRejectedRefresh).mockReturnValueOnce(true);
    const chat = subscribeAppSocket();
    dispatch(chat.socket, 'connect');
    dispatch(chat.socket, 'disconnect', 'io server disconnect');
    await vi.waitFor(() => expect(clearAuthAndRedirect).toHaveBeenCalledTimes(1));
    expect(chat.socket.connect).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect a closed session when its refresh finishes', async () => {
    let finishRefresh!: (token: string) => void;
    vi.mocked(ensureFreshToken).mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve; }));
    const old = subscribeAppSocket();
    dispatch(old.socket, 'connect');
    dispatch(old.socket, 'disconnect', 'io server disconnect');
    closeAppSocket();
    const next = subscribeAppSocket();
    finishRefresh('old-token');
    await Promise.resolve();
    old.release();

    expect(old.socket.connect).toHaveBeenCalledTimes(1);
    expect(next.socket).not.toBe(old.socket);
    expect(next.socket.disconnect).not.toHaveBeenCalled();
    expect(clearAuthAndRedirect).not.toHaveBeenCalled();
  });
});
