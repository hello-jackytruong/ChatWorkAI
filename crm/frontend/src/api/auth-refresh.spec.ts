import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios, { AxiosError } from 'axios';
import { ensureFreshToken, isRejectedRefresh, resetAuthSession } from './index';

vi.mock('axios', async (importOriginal) => ({
  ...await importOriginal<typeof import('axios')>(),
  default: {
    create: () => ({
      defaults: { timeout: 30000 },
      interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    }),
    post: vi.fn(),
    isAxiosError: (error: unknown) => error instanceof Error && 'isAxiosError' in error,
  },
}));
vi.mock('@/router/index', () => ({ router: {} }));
vi.mock('@/composables/use-toast', () => ({ useToast: vi.fn() }));
vi.mock('@/api/socket', () => ({ closeAppSocket: vi.fn() }));

beforeEach(() => {
  const state = new Map([['token', 'access-a'], ['refreshToken', 'refresh-a']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => state.get(key) ?? null,
    setItem: (key: string, value: string) => state.set(key, value),
    removeItem: (key: string) => state.delete(key),
  });
  vi.mocked(axios.post).mockReset();
  resetAuthSession();
});
afterEach(() => {
  resetAuthSession();
  vi.unstubAllGlobals();
});

describe('refresh session protection', () => {
  it('does not restore credentials after logout in another tab', async () => {
    let finish!: (value: { data: { token: string; refreshToken: string } }) => void;
    vi.mocked(axios.post).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const refresh = ensureFreshToken();
    localStorage.removeItem('token');
    localStorage.removeItem('refreshToken');
    finish({ data: { token: 'late-access', refreshToken: 'late-refresh' } });

    await expect(refresh).rejects.toThrow('auth session changed');
    expect(localStorage.getItem('token')).toBeNull();
    expect(localStorage.getItem('refreshToken')).toBeNull();
  });

  it('does not treat the old refresh rejection as a rejection of a new login', async () => {
    let fail!: (reason: unknown) => void;
    vi.mocked(axios.post).mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    const refresh = ensureFreshToken();
    localStorage.setItem('token', 'access-b');
    localStorage.setItem('refreshToken', 'refresh-b');
    const rejected = Object.assign(new AxiosError('refresh invalid'), { response: { status: 401 } });
    fail(rejected);

    const error = await refresh.catch((value: unknown) => value);
    expect(error).toEqual(new Error('auth session changed'));
    expect(isRejectedRefresh(error)).toBe(false);
    expect(localStorage.getItem('token')).toBe('access-b');
    expect(localStorage.getItem('refreshToken')).toBe('refresh-b');
  });
});
