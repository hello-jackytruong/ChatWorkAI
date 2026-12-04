import { generateRSAKeyPair, SyncEventType, type SyncEvent } from '@softtynet/zca-js';

export const PHONE_BACKUP_MAX_BYTES = 32 * 1024 * 1024;
export type PhoneBackupInfo = {
  url: string;
  size: number;
  checksum: string;
  sequence: number;
  encryptedKey: string;
};
type PhoneApi = {
  listener: {
    on(event: 'sync_event', callback: (value: SyncEvent) => void): unknown;
    off(event: 'sync_event', callback: (value: SyncEvent) => void): unknown;
  };
  requestSyncFromPhone(options: { pcName: string; publicKeyBase64: string; privateKey: string }): Promise<{ success: boolean }>;
  cancelPullMobile(options: { public_key: string; pc_name: string }): Promise<unknown>;
};

export class PhoneSyncError extends Error {
  constructor(readonly code: string) { super(code); }
}

/** The public key identifies one manual request, including when two sessions return late events. */
export async function receivePhoneBackup(
  api: PhoneApi,
  checkpoint: () => Promise<void>,
  progress: (phase: 'awaiting_confirmation' | 'awaiting_backup') => void | Promise<void>,
) {
  const credentials = generateRSAKeyPair();
  const pcName = 'ChatWorkAI';
  let resolve!: (file: PhoneBackupInfo) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<PhoneBackupInfo>(done => { resolve = done; });
  const failure = new Promise<never>((_, fail) => { reject = fail; });
  let confirmed = false;
  let ended = false;
  let monitoring = false;
  let requested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = (ms: number, code: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => reject(new PhoneSyncError(code)), ms);
    timer.unref();
  };
  const listen = (event: SyncEvent) => {
    if (ended || event.type === SyncEventType.UNKNOWN || event.type === SyncEventType.TRANSFER_AFTER_LOGIN ||
        event.data?.public_key !== credentials.publicKeyBase64) return;
    if (event.type === SyncEventType.TRANSFER_ERROR) {
      reject(new PhoneSyncError('ZALO_PHONE_TRANSFER_FAILED'));
      return;
    }
    if (event.type === SyncEventType.USER_CONFIRM) {
      if (confirmed) return;
      if (event.data.user_action !== 1) {
        reject(new PhoneSyncError('ZALO_PHONE_DECLINED'));
        return;
      }
      confirmed = true;
      deadline(180_000, 'ZALO_PHONE_BACKUP_TIMEOUT');
      void Promise.resolve().then(() => progress('awaiting_backup')).catch(reject);
      return;
    }
    if (!confirmed || event.type !== SyncEventType.SYNCMSG_INFO) return;
    const info = event.data;
    // The pinned SDK describes sequence fields but supplies no per-part manifest.
    // A staging probe accepts only the initial full transfer envelope.
    if (info.from_seq_id !== 0 || info.is_full_transfer !== 1) {
      reject(new PhoneSyncError('ZALO_PHONE_TRANSFER_FORMAT_UNVERIFIED'));
      return;
    }
    if (!Number.isSafeInteger(info.file_size) || info.file_size <= 0 || info.file_size > PHONE_BACKUP_MAX_BYTES ||
        typeof info.url !== 'string' || info.url.length > 4096 ||
        typeof info.encrypted_key !== 'string' || info.encrypted_key.length > 2048 ||
        typeof info.checksum_code !== 'string' || info.checksum_code.length > 256) {
      reject(new PhoneSyncError('ZALO_PHONE_BACKUP_INVALID'));
      return;
    }
    resolve({ url: info.url, size: info.file_size, checksum: info.checksum_code,
      sequence: info.from_seq_id, encryptedKey: info.encrypted_key });
  };
  await checkpoint();
  await progress('awaiting_confirmation');
  const watcher = setInterval(() => {
    if (monitoring || ended) return;
    monitoring = true;
    void checkpoint().catch(reject).finally(() => { monitoring = false; });
  }, 2000);
  watcher.unref();
  api.listener.on('sync_event', listen);
  let received = false;
  try {
    deadline(60_000, 'ZALO_PHONE_CONFIRMATION_TIMEOUT');
    requested = true;
    const request = api.requestSyncFromPhone({ pcName, publicKeyBase64: credentials.publicKeyBase64, privateKey: credentials.privateKey });
    // Release the waiting job on failure or deadline even if the SDK hangs.
    // The accepted file still requires both a successful request and consent.
    const [info] = await Promise.race([failure, Promise.all([promise, request.then(result => {
      if (!result.success) throw new PhoneSyncError('ZALO_PHONE_TRANSFER_FAILED');
    })])]);
    await checkpoint();
    received = true;
    return { info, privateKey: credentials.privateKey };
  } finally {
    ended = true;
    clearInterval(watcher);
    clearTimeout(timer);
    api.listener.off('sync_event', listen);
    if (requested && !received) {
      void Promise.resolve().then(() => api.cancelPullMobile({
        pc_name: pcName, public_key: credentials.publicKeyBase64,
      })).catch(() => {});
    }
  }
}
