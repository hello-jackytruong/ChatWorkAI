import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'socket.io';
import { registerZaloSocketHandlers } from '../../src/modules/zalo/zalo-socket.js';

const { findAccount, resumeQr, currentAuth } = vi.hoisted(() => ({
  findAccount: vi.fn(), resumeQr: vi.fn(), currentAuth: vi.fn(),
}));
vi.mock('../../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { resumeQr } }));
vi.mock('../../src/shared/database/prisma-client.js', () => ({
  prisma: { zaloAccount: { findFirst: findAccount } },
}));
vi.mock('../../src/shared/realtime/socket-auth.js', () => ({
  getSocketAuth: () => ({ orgId: 'org-a', userId: 'owner-a', role: 'member' }),
  getCurrentSocketAuth: currentAuth,
}));
vi.mock('../../src/shared/tenant/tenant-context.js', () => ({
  withTenant: (_orgId: string, run: () => unknown) => run(),
}));

function connect() {
  const handlers: Record<string, (...args: any[]) => unknown> = {};
  const socket = {
    connected: true,
    join: vi.fn(),
    leave: vi.fn(),
    on(event: string, handler: (...args: any[]) => unknown) { handlers[event] = handler; },
  };
  const io = {
    on(_event: string, handler: (value: typeof socket) => void) { handler(socket); },
  };
  registerZaloSocketHandlers(io as unknown as Server);
  return {
    socket,
    subscribe: (ack: (result: { ok: boolean }) => void, resumeQr = false) =>
      handlers['zalo:subscribe']({ accountId: 'nick', resumeQr }, ack),
    unsubscribe: () => handlers['zalo:unsubscribe']({ accountId: 'nick' }),
  };
}

beforeEach(() => {
  findAccount.mockReset();
  resumeQr.mockClear();
  currentAuth.mockReset().mockResolvedValue({ orgId: 'org-a', userId: 'owner-a', role: 'member' });
});

describe('QR socket room subscription', () => {
  it('acknowledges after joining so the first QR event has a listener', async () => {
    findAccount.mockResolvedValue({ orgId: 'org-a', ownerUserId: 'owner-a' });
    const { socket, subscribe } = connect();
    const ack = vi.fn(() => expect(socket.join).toHaveBeenCalledWith('org:org-a:qr:nick'));
    await subscribe(ack);
    expect(ack).toHaveBeenCalledExactlyOnceWith({ ok: true });
  });

  it('replays the current QR only on an authorized resume', async () => {
    findAccount.mockResolvedValue({ orgId: 'org-a', ownerUserId: 'owner-a' });
    const { socket, subscribe } = connect();
    await subscribe(vi.fn(), true);
    expect(resumeQr).toHaveBeenCalledExactlyOnceWith('nick', socket);

    resumeQr.mockClear();
    findAccount.mockResolvedValue({ orgId: 'org-a', ownerUserId: 'another-user' });
    const ack = vi.fn();
    await subscribe(ack, true);
    expect(ack).toHaveBeenCalledExactlyOnceWith({ ok: false });
    expect(resumeQr).not.toHaveBeenCalled();
  });

  it('rejects a subscription to an account from another organization', async () => {
    findAccount.mockResolvedValue(null);
    const { socket, subscribe } = connect();
    const ack = vi.fn();
    await subscribe(ack);
    expect(socket.join).not.toHaveBeenCalled();
    expect(findAccount).toHaveBeenCalledWith({
      where: { id: 'nick', orgId: 'org-a', archivedAt: null },
      select: { ownerUserId: true },
    });
    expect(ack).toHaveBeenCalledExactlyOnceWith({ ok: false });
  });

  it('requires the current owner of the nick even for organization administrators', async () => {
    currentAuth.mockResolvedValue({ orgId: 'org-a', userId: 'admin-a', role: 'admin' });
    findAccount.mockResolvedValue({ ownerUserId: 'owner-a' });
    const { socket, subscribe } = connect();
    const ack = vi.fn();
    await subscribe(ack, true);
    expect(socket.join).not.toHaveBeenCalled();
    expect(resumeQr).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledExactlyOnceWith({ ok: false });
  });

  it('does not join if the dialog closed while account lookup was pending', async () => {
    let finishLookup!: (account: { orgId: string; ownerUserId: string }) => void;
    findAccount.mockReturnValue(new Promise(resolve => { finishLookup = resolve; }));
    const { socket, subscribe, unsubscribe } = connect();
    const ack = vi.fn();
    const pending = subscribe(ack);
    await Promise.resolve();
    unsubscribe();
    finishLookup({ orgId: 'org-a', ownerUserId: 'owner-a' });
    await pending;
    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.leave).toHaveBeenCalledExactlyOnceWith('org:org-a:qr:nick');
    expect(ack).toHaveBeenCalledExactlyOnceWith({ ok: false });
  });
});
