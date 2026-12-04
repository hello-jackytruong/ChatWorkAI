import { describe, expect, it, vi } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withTenant } from '../src/shared/tenant/tenant-context.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('durable Zalo import run', () => {
  const f = catalogApp();
  it('rejects writes by a fenced old generation', async () => {
    const { claimHistoryWriter } = await import('../src/modules/zalo/zalo-history-repository.js');
    const scope = { orgId: f.org(), accountId: f.account() };
    await withTenant(scope.orgId, async () => {
      const previous = await claimHistoryWriter(scope, async () => {});
      const current = await claimHistoryWriter(scope, async () => {});
      await expect(previous(async () => 1)).rejects.toThrow('ZALO_SYNC_LEASE_EXPIRED');
      await expect(current(async () => 2)).resolves.toBe(2);
    });
  });
  it('queues storage deletion on recall and removes only the private archived bytes', async () => {
    const root = await mkdtemp('/tmp/zalo-history-media-test-');
    const fakeKey = 'aa/' + 'a'.repeat(64);
    const file = join(root, fakeKey);
    try {
      vi.stubEnv('ZALO_HISTORY_MEDIA_PRIVATE_DIR', root);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, 'attachment');
      await f.pool().query(
        "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES('media-conv',$1,$2,'321')",
        [f.org(), f.account()],
      );
      await f.pool().query(
        "INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES('history-media-message','media-conv','contact','caption',now())",
      );
      await f.pool().query(
        "INSERT INTO zalo_history_media(org_id,account_id,message_id,slot,status,kind,storage_key) VALUES($1,$2,'history-media-message',0,'ready','image',$3)",
        [f.org(), f.account(), fakeKey],
      );
      await f.pool().query("UPDATE messages SET is_deleted=true WHERE id='history-media-message'");
      expect((await f.pool().query('SELECT storage_key FROM zalo_history_media_deletes')).rows).toEqual([{ storage_key: fakeKey }]);
      const { cleanHistoryMediaObjects } = await import('../src/modules/zalo/zalo-history-media.js');
      await cleanHistoryMediaObjects();
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await f.pool().query('SELECT storage_key FROM zalo_history_media_deletes')).rowCount).toBe(0);
    } finally {
      vi.stubEnv('ZALO_HISTORY_MEDIA_PRIVATE_DIR', '');
      await rm(root, { recursive: true, force: true });
    }
  });
  it('recovers the original receipt, resume cursor and counts without Redis', async () => {
    const { saveHistoryRun, readHistoryRun, historyGroupCursor, saveHistoryGroupCursor, updateHistoryRun } =
      await import('../src/modules/zalo/zalo-history-repository.js');
    const scope = { orgId: f.org(), accountId: f.account(), actorId: 'fixture-actor' };
    const operation = { operationId: 'first-import', accountId: scope.accountId, status: 'pending' as const,
      target: 'history' as const, acceptedAt: new Date().toISOString(), finishedAt: null };
    await withTenant(scope.orgId, async () => {
      await saveHistoryRun(scope, 'foo', operation);
      await saveHistoryGroupCursor(scope, operation.operationId, '123', '9007199254740993');
      await updateHistoryRun(scope, operation.operationId, { status: 'partial', result: { messagesBackfilled: 13 } });
      expect(await readHistoryRun(scope, { key: 'foo' })).toMatchObject({ status: 'partial', operationId: operation.operationId,
        result: { messagesBackfilled: 13 } });
      expect(await historyGroupCursor(scope, operation.operationId, '123')).toBe('9007199254740993');
      expect(await readHistoryRun({ ...scope, accountId: f.account(2) }, { operationId: operation.operationId })).toBeNull();
    });
  });
});
