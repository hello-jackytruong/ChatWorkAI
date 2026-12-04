import { effectScope } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useZaloHistorySync, describeHistoryOperation } from './use-zalo-history-sync';

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { post, get } }));

describe('history sync operations', () => {
  beforeEach(() => { post.mockReset(); get.mockReset(); });

  it('starts a background operation without waiting for the import to finish', async () => {
    const scope = effectScope();
    try {
      const sync = scope.run(useZaloHistorySync)!;
      post.mockResolvedValue({ data: { operation: { accountId: 'nick', operationId: 'job', target: 'history', status: 'pending' } } });
      await sync.start('nick');
      expect(post).toHaveBeenCalledWith('/zalo-accounts/nick/sync-operations', {
        target: 'history', confirm: true, idempotencyKey: expect.any(String),
      }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(sync.operation.value?.status).toBe('pending');
    } finally { scope.stop(); }
  });

  it('does not apply the result from a different account when switching', async () => {
    const scope = effectScope();
    try {
      const sync = scope.run(useZaloHistorySync)!;
      let resolveOld!: (value: unknown) => void;
      const old = new Promise<unknown>(resolve => { resolveOld = resolve; });
      get.mockReturnValueOnce(old).mockResolvedValueOnce({ data: { operation: null } });
      const first = sync.track('old');
      await sync.track('new');
      resolveOld({ data: { operation: { accountId: 'old', operationId: 'job', target: 'history', status: 'completed' } } });
      await first;
      expect(sync.operation.value).toBeNull();
    } finally { scope.stop(); }
  });

  it('differentiates partial results and interrupted jobs from completion', () => {
    expect(describeHistoryOperation({ accountId: 'nick', operationId: 'job', target: 'history', status: 'partial',
      result: { messagesBackfilled: 10, errors: 2 } })).toContain('một phần');
    expect(describeHistoryOperation({ accountId: 'nick', operationId: 'job', target: 'history', status: 'interrupted' })).toContain('gián đoạn');
  });
});
