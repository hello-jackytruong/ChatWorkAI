import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { receivePhoneBackup } from '../src/modules/zalo/zalo-phone-transfer.js';

const fixture = () => {
  const listener = new EventEmitter();
  const api = {
    listener,
    requestSyncFromPhone: vi.fn().mockResolvedValue({ success: true }),
    cancelPullMobile: vi.fn().mockResolvedValue({}),
  };
  const checkpoint = vi.fn().mockResolvedValue(undefined);
  const dispatch = (type: string, data: Record<string, unknown> = {}, same = true) => {
    const options = api.requestSyncFromPhone.mock.calls[0][0];
    listener.emit('sync_event', { type, data: { ...data, public_key: same ? options.publicKeyBase64 : 'other' } });
  };
  return { api, listener, checkpoint, dispatch };
};

describe('consented phone transfer', () => {
  it('discards stale events and accepts only matching confirmed backup metadata', async () => {
    const { api, listener, checkpoint, dispatch } = fixture();
    const phase = vi.fn();
    const run = receivePhoneBackup(api, checkpoint, phase);
    await vi.waitFor(() => expect(api.requestSyncFromPhone).toHaveBeenCalledOnce());
    dispatch('user_confirm', { user_action: 1 }, false);
    dispatch('syncmsg_info', { url: 'https://example.invalid/file', file_size: 20 });
    expect(phase).toHaveBeenCalledTimes(1);
    dispatch('user_confirm', { user_action: 1 });
    dispatch('syncmsg_info', { url: 'https://example.invalid/file', file_size: 20, from_seq_id: 0, is_full_transfer: 1,
      encrypted_key: 'YWJj', checksum_code: 'abc' });
    await expect(run).resolves.toMatchObject({ info: { size: 20, sequence: 0, checksum: 'abc' } });
    expect(listener.listenerCount('sync_event')).toBe(0);
  });

  it('ends a declined session without accepting a late response', async () => {
    const { api, listener, checkpoint, dispatch } = fixture();
    const run = receivePhoneBackup(api, checkpoint, vi.fn());
    await vi.waitFor(() => expect(api.requestSyncFromPhone).toHaveBeenCalledOnce());
    dispatch('user_confirm', { user_action: 0 });
    await expect(run).rejects.toThrow('ZALO_PHONE_DECLINED');
    expect(listener.listenerCount('sync_event')).toBe(0);
    expect(api.cancelPullMobile).toHaveBeenCalledOnce();
  });
});
