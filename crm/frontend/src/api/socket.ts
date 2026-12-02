import { io, type Socket } from 'socket.io-client';
import { ensureFreshToken, clearAuthAndRedirect, isRejectedRefresh } from '@/api/index';

type SocketStatus = 'connected' | 'disconnected' | 'reconnecting';

interface SocketConsumer {
  onStatusChange?: (status: SocketStatus) => void;
  onReconnect?: () => void;
  onInitialConnect?: () => void;
}

export interface AppSocketSubscription {
  on: (event: string, listener: (...args: any[]) => void) => void;
  socket: Socket;
  release: () => void;
}

const AUTH_ERROR = /unauthorized|token_expired|legacy_token_rejected|invalid|jwt|auth/i;
let connection: ReturnType<typeof createConnection> | undefined;

function notify(event: string, listener: () => void) {
  try {
    listener();
  } catch (error) {
    console.error(`[socket] Listener failed for ${event}`, error instanceof Error ? error.name : '');
  }
}

function createConnection() {
  const socket = io({
    autoConnect: false,
    transports: ['websocket', 'polling'],
    tryAllTransports: true,
    auth: (cb: (data: { token: string }) => void) =>
      cb({ token: localStorage.getItem('token') ?? '' }),
  });
  const consumers = new Set<SocketConsumer>();
  let closed = false;
  let wasConnected = false;
  let healing = false;
  let authRetries = 0;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let status: SocketStatus = 'disconnected';

  function updateStatus(next: SocketStatus) {
    status = next;
    for (const consumer of consumers) {
      notify('status', () => consumer.onStatusChange?.(next));
    }
  }

  async function healAuth() {
    if (healing || closed || authRetries >= 5 || !localStorage.getItem('token')) return;
    healing = true;
    authRetries++;
    updateStatus('reconnecting');
    try {
      await ensureFreshToken();
      if (!closed && !socket.active && localStorage.getItem('token')) socket.connect();
    } catch (err) {
      if (closed) return;
      if (isRejectedRefresh(err)) {
        clearAuthAndRedirect();
        return;
      }
      updateStatus('disconnected');
      if (authRetries < 5) recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        void healAuth();
      }, 1000 * 2 ** (authRetries - 1));
    } finally {
      healing = false;
    }
  }

  function wake() {
    if (document.hidden || socket.connected || socket.active || healing || closed) return;
    if (!localStorage.getItem('token')) return;
    clearTimeout(recoveryTimer);
    authRetries = 0;
    socket.connect();
  }

  socket.on('connect', () => {
    clearTimeout(recoveryTimer);
    authRetries = 0;
    const reconnecting = wasConnected;
    wasConnected = true;
    updateStatus('connected');
    for (const consumer of consumers) {
      if (reconnecting) notify('reconnect', () => consumer.onReconnect?.());
      else notify('connect', () => consumer.onInitialConnect?.());
    }
  });
  socket.on('disconnect', (reason) => {
    updateStatus('disconnected');
    if (reason === 'io server disconnect') void healAuth();
  });
  socket.on('connect_error', (error) => {
    if (AUTH_ERROR.test(error.message)) void healAuth();
  });
  function logOutOtherTab(event: StorageEvent) {
    if ((event.key === 'token' || event.key === null) && !localStorage.getItem('token')) {
      clearAuthAndRedirect();
    }
  }

  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  window.addEventListener('storage', logOutOtherTab);

  return {
    socket,
    consumers,
    get status() { return status; },
    reconnect() {
      if (closed || healing || !localStorage.getItem('token')) return;
      clearTimeout(recoveryTimer);
      authRetries = 0;
      socket.disconnect();
      socket.sendBuffer.length = 0;
      updateStatus('reconnecting');
      socket.connect();
    },
    close() {
      closed = true;
      clearTimeout(recoveryTimer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('storage', logOutOtherTab);
      updateStatus('disconnected');
      consumers.clear();
      socket.removeAllListeners();
      socket.disconnect();
      socket.sendBuffer.length = 0;
    },
  };
}

/** Each consumer owns its listeners. The tab shares one transport and one auth recovery. */
export function subscribeAppSocket(options: SocketConsumer = {}): AppSocketSubscription {
  const isNew = !connection;
  const shared = connection ??= createConnection();
  const { socket, consumers } = shared;
  const consumer = { ...options };
  const cleanups: Array<() => void> = [];
  let released = false;
  consumers.add(consumer);
  notify('status', () => options.onStatusChange?.(shared.status));
  if (isNew && localStorage.getItem('token')) socket.connect();

  return {
    socket,
    on(event, listener) {
      if (released || connection !== shared) return;
      const handler = (...args: any[]) => notify(event, () => listener(...args));
      socket.on(event, handler);
      cleanups.push(() => socket.off(event, handler));
    },
    release() {
      if (released) return;
      released = true;
      for (const cleanup of cleanups) cleanup();
      consumers.delete(consumer);
      if (consumers.size === 0) {
        // Route changes can unmount one consumer and mount another in the same render.
        queueMicrotask(() => {
          if (connection === shared && consumers.size === 0) closeAppSocket();
        });
      }
    },
  };
}

export function closeAppSocket() {
  const shared = connection;
  connection = undefined;
  shared?.close();
}

/** Bind the authenticated transport to the current HttpOnly Privacy session. */
export function reconnectAppSocket() {
  connection?.reconnect();
}
