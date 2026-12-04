import { describe, expect, it, vi } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('CRM đang nâng cấp schema chatbot', () => {
  const f = catalogApp({ bots: true });
  it('keeps the inbox manual and gives the admin an actionable status until migration completes', async () => {
    const { consolidateContactConversations } =
      await import('../src/modules/contacts/conversation-consolidate.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    await f
      .pool()
      .query(
        "INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES('partial-contact',$1,'CRM',now())",
        [f.org()],
      );
    await f.pool().query(
      `INSERT INTO conversations(id,org_id,contact_id,zalo_account_id,external_thread_id)
      VALUES('partial-a',$1,'partial-contact',$2,'partial-uid-a'),('partial-b',$1,'partial-contact',$2,'partial-uid-b')`,
      [f.org(), f.account()],
    );
    await f.pool().query('ALTER TABLE chatbot_quota_limits RENAME TO upgrade_pending_limits');
    try {
      expect(
        (await withTenant(f.org(), () => consolidateContactConversations('partial-contact')))
          .conversationsRemoved,
      ).toBe(0);
      const ctl = await f.call('GET', '/threads/local-test/control');
      expect(ctl.statusCode).toBe(200);
      expect(ctl.json()).toMatchObject({ mode: 'human', enabled: false, botId: null });
      expect((await f.call('GET', '/threads/local-test/drafts')).json()).toEqual({ drafts: [] });
      const config = await f.call('GET', '/bots');
      expect(config.statusCode).toBe(503);
      expect(config.json().code).toBe('CHATBOT_MIGRATION_REQUIRED');
    } finally {
      await f.pool().query('ALTER TABLE upgrade_pending_limits RENAME TO chatbot_quota_limits');
    }
    expect(
      (await withTenant(f.org(), () => consolidateContactConversations('partial-contact')))
        .conversationsRemoved,
    ).toBe(1);
    expect((await f.call('GET', '/bots')).statusCode).toBe(200);
  });
  it('imports older messages without changing current unread, group metadata or timeline ordering', async () => {
    const { handleIncomingMessage } = await import('../src/modules/chat/message-handler.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    const at = Date.now() - 10_000;
    const message = {
      accountId: f.account(), threadId: 'retro-history-group', threadType: 'group' as const,
      isSelf: false, senderUid: '100', senderName: 'Test', content: 'current',
      contentType: 'text', msgId: '441233', timestamp: at, groupName: 'Tên hiện tại',
    };
    const live = await withTenant(f.org(), () => handleIncomingMessage(message));
    expect(live).toBeTruthy();
    const query = 'SELECT unread_count, group_name, last_message_at FROM conversations WHERE id=$1';
    const baseline = (await f.pool().query(query, [live!.conversationId])).rows[0];
    const old = await withTenant(f.org(), () => handleIncomingMessage({
      ...message, content: 'older', msgId: '441232', timestamp: at - 60_000,
      isBackfill: true, groupName: 'Tên cũ',
    }));
    expect(old).toBeTruthy();
    const { rows: [state] } = await f.pool().query(query, [live!.conversationId]);
    expect(state.unread_count).toBe(baseline.unread_count);
    expect(state.group_name).toBe('Tên hiện tại');
    expect(state.last_message_at).toEqual(baseline.last_message_at);
  });
  it('does not restore a recalled message whose undo arrived before history', async () => {
    const { handleIncomingMessage, handleMessageUndo } = await import('../src/modules/chat/message-handler.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    await withTenant(f.org(), () => handleMessageUndo(f.account(), { globalMsgIdNum: 665544n, cliMsgIdNum: null }));
    const saved = await withTenant(f.org(), () => handleIncomingMessage({
      accountId: f.account(), threadId: 'recall-fixture', threadType: 'group', isSelf: false,
      senderUid: '100', senderName: 'Test', content: 'Recall', contentType: 'text',
      msgId: '665544', timestamp: Date.now(), isBackfill: true, throwOnFailure: true,
    }));
    expect(saved?.message).toMatchObject({ isDeleted: true, content: '' });
  });
  it('keeps ordinary CRM messages, recalls, merges and manual sends working before the chatbot tables exist', async () => {
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    const { handleIncomingMessage, handleMessageUndo } =
      await import('../src/modules/chat/message-handler.js');
    const { beforeManualSend } = await import('../src/modules/chatbot/store.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    const { observeFriend } = await import('../src/modules/chatbot/assistance.js');
    const { consolidateContactConversations } =
      await import('../src/modules/contacts/conversation-consolidate.js');
    const pool = f.pool(),
      org = f.org(),
      account = f.account();
    const tables = await pool.query<{ name: string }>(
      "SELECT tablename AS name FROM pg_tables WHERE schemaname='public' AND starts_with(tablename,'chatbot_')",
    );
    await pool.query('CREATE SCHEMA pending_chatbot');
    try {
      for (const { name } of tables.rows)
        await pool.query(`ALTER TABLE public."${name}" SET SCHEMA pending_chatbot`);
      const { startBotWorker, stopBotWorker } = await import('../src/modules/chatbot/worker.js');
      const { zaloPool } = await import('../src/modules/zalo/zalo-pool.js');
      const { logger } = await import('../src/shared/utils/logger.js');
      const sessions = vi.spyOn(zaloPool, 'getAllStatuses').mockReturnValue({ [account]: 'connected' });
      const errors = vi.spyOn(logger, 'error');
      try {
        startBotWorker();
        await vi.waitFor(() => expect(sessions).toHaveBeenCalled(), { timeout: 3000 });
        await stopBotWorker();
        expect(errors).not.toHaveBeenCalledWith('[chatbot] worker tick failed', expect.anything());
      } finally {
        await stopBotWorker();
        errors.mockRestore();
        sessions.mockRestore();
      }
      const { findExistingUserConversation } = await import('../src/modules/chat/conversation-resolver.js');
      expect(
        await withTenant(org, () =>
          findExistingUserConversation({
            orgId: org,
            nickId: account,
            externalThreadId: 'missing-peer',
            contactId: null,
          }),
        ),
      ).toBeNull();
      const saved = await withTenant(org, () =>
        handleIncomingMessage({
          accountId: account,
          threadId: 'group-fixture',
          threadType: 'group',
          isSelf: false,
          senderUid: 'customer',
          senderName: 'Khách',
          groupName: 'Nhóm',
          timestamp: Date.now(),
          content: 'Chào',
          contentType: 'text',
          msgId: '443322',
        }),
      );
      expect(saved?.message.id).toBeTruthy();
      expect(await beforeManualSend(org, saved!.message.conversationId, null)).toBe(false);
      await withTenant(org, () => handleMessageUndo(account, { globalMsgIdNum: 443322n, cliMsgIdNum: null }));
      expect(
        (await pool.query('SELECT is_deleted FROM messages WHERE id=$1', [saved!.message.id])).rows,
      ).toEqual([{ is_deleted: true }]);
      await withTenant(org, () =>
        observeFriend(org, account, { type: 1, isSelf: false, threadId: 'customer', data: {} }, new Date()),
      );
      await pool.query(
        "INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES('merge-contact',$1,'CRM',now())",
        [org],
      );
      await pool.query(
        `INSERT INTO conversations(id,org_id,contact_id,zalo_account_id,external_thread_id)
        VALUES('merge-a',$1,'merge-contact',$2,'uid-a'),('merge-b',$1,'merge-contact',$2,'uid-b')`,
        [org, account],
      );
      await pool.query(`INSERT INTO messages(id,conversation_id,sender_type,zalo_msg_id,sent_at) VALUES
        ('copy-a','merge-a','contact','duplicate',now()),('copy-b','merge-b','contact','duplicate',now())`);
      expect(
        (await withTenant(org, () => consolidateContactConversations('merge-contact'))).conversationsRemoved,
      ).toBe(1);
      expect((await pool.query("SELECT id FROM messages WHERE zalo_msg_id='duplicate'")).rowCount).toBe(1);
    } finally {
      for (const { name } of tables.rows)
        await pool.query(`ALTER TABLE IF EXISTS pending_chatbot."${name}" SET SCHEMA public`);
      await pool.query('DROP SCHEMA pending_chatbot');
    }
  }, 30000);
});
