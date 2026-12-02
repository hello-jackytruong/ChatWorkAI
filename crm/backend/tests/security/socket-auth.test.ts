import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSocketAuth, getSocketAuth } from '../../src/shared/realtime/socket-auth.js';

const { loadCurrentPrincipal } = vi.hoisted(() => ({ loadCurrentPrincipal: vi.fn() }));
vi.mock('../../src/modules/auth/current-principal.js', () => ({ loadCurrentPrincipal }));

type Middleware = (socket: any, next: (err?: Error) => void) => Promise<void>;
type ConnectionHandler = (socket: any) => void;

function makeIo() {
  let middleware: Middleware;
  let handleConnection: ConnectionHandler;
  const io = {
    use: (fn: Middleware) => { middleware = fn; },
    on: (event: string, fn: ConnectionHandler) => { if (event === 'connection') handleConnection = fn; },
  } as any;
  return {
    io,
    authenticate: (socket: any, next: (err?: Error) => void) => middleware(socket, next),
    connect: (socket: any) => handleConnection(socket),
  };
}

function makeApp(verify: (token: string) => unknown) {
  return { jwt: { verify } } as any;
}

function makeSocket(token?: string) {
  return {
    id: 's1',
    handshake: { auth: token ? { token, orgId: 'other-org' } : {}, headers: {} },
    data: {},
    join: vi.fn(),
    disconnect: vi.fn(),
    once: vi.fn(),
  };
}

function verifiedClaim() {
  return { id: 'u1', orgId: 'org-a', role: 'admin', tv: 0, sid: 'session', typ: 'access', exp: Math.floor(Date.now() / 1000) + 60 };
}

beforeEach(() => {
  loadCurrentPrincipal.mockReset().mockResolvedValue({ id: 'u1', orgId: 'org-a', role: 'member', tv: 0 });
});

describe('socket authentication', () => {
  it('requires an authenticated access credential', async () => {
    const { io, authenticate } = makeIo();
    registerSocketAuth(io, makeApp(() => { throw new Error('invalid'); }));
    for (const socket of [makeSocket(), makeSocket('invalid')]) {
      const next = vi.fn();
      await authenticate(socket, next);
      expect(next).toHaveBeenCalledExactlyOnceWith(new Error('unauthorized'));
    }
  });

  it('requires a current session and uses the current organization and role', async () => {
    const { io, authenticate, connect } = makeIo();
    const claim = verifiedClaim();
    registerSocketAuth(io, makeApp(() => claim));
    const socket = makeSocket('valid');
    const next = vi.fn();
    await authenticate(socket, next);
    expect(next).toHaveBeenCalledExactlyOnceWith();
    expect(getSocketAuth(socket)).toMatchObject({ userId: 'u1', orgId: 'org-a', role: 'member', sid: 'session', tv: 0 });
    connect(socket);
    expect(socket.join).toHaveBeenCalledExactlyOnceWith(['org:org-a', 'org:org-a:user:u1']);
  });

  it('rejects revoked sessions', async () => {
    const { io, authenticate } = makeIo();
    loadCurrentPrincipal.mockResolvedValue(null);
    registerSocketAuth(io, makeApp(verifiedClaim));
    const next = vi.fn();
    await authenticate(makeSocket('revoked'), next);
    expect(next).toHaveBeenCalledExactlyOnceWith(new Error('unauthorized'));
  });

  it('rejects expired access credentials', async () => {
    const { io, authenticate } = makeIo();
    registerSocketAuth(io, makeApp(() => ({ ...verifiedClaim(), exp: Math.floor(Date.now() / 1000) - 10 })));
    const next = vi.fn();
    await authenticate(makeSocket('expired'), next);
    expect(next).toHaveBeenCalledExactlyOnceWith(new Error('token_expired'));
  });

  it('rejects legacy credentials without a session family', async () => {
    const { io, authenticate } = makeIo();
    registerSocketAuth(io, makeApp(() => ({ ...verifiedClaim(), typ: undefined, sid: undefined })));
    const next = vi.fn();
    await authenticate(makeSocket('legacy'), next);
    expect(next).toHaveBeenCalledExactlyOnceWith(new Error('legacy_token_rejected'));
  });
});
