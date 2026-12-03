import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

it.runIf(process.env.CHATBOT_DB_TEST === '1')('upgrades first-release workspace data and keeps the old OAuth identity and policy', async () => {
  const temp = await mkdtemp('/tmp/zcrm-mcp-upgrade-');
  const migrations = join(temp, 'migrations');
  const backend = fileURLToPath(new URL('../', import.meta.url));
  const baseline = '20261202001200_mcp_workspace_management';
  let db: Awaited<ReturnType<typeof createChatbotDb>> | undefined;
  try {
    await mkdir(migrations);
    const originals = join(backend, 'prisma', 'migrations');
    for (const entry of await readdir(originals, { withFileTypes: true })) {
      if (entry.name === 'migration_lock.toml' || (entry.isDirectory() && entry.name <= baseline)) {
        await cp(join(originals, entry.name), join(migrations, entry.name), { recursive: true });
      }
    }
    const config = join(temp, 'prisma.config.ts');
    await writeFile(config, `export default { schema: ${JSON.stringify(join(backend, 'prisma/schema.prisma'))},
      migrations: { path: ${JSON.stringify(migrations)} }, datasource: { url: process.env.DATABASE_URL } };`);
    db = await createChatbotDb(config);
    const [org, owner, connection, trace, audit] = Array.from({ length: 5 }, () => randomUUID());
    await db.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES($1,$1,now())', [org]);
    await db.pool.query(`INSERT INTO mcp_workspace_policies(org_id,enabled,version,updated_by,updated_at)
      VALUES($1,false,7,$2,now())`, [org, owner]);
    await db.pool.query(`INSERT INTO mcp_oauth_connections(id,org_id,user_id,issuer,grant_id,client_id,scopes,status,generation,revoked_at,updated_at)
      VALUES($1,$2,$3,'https://fixture.example.test','legacy-grant','fixture',ARRAY['crm:write'],'revoked',1,now(),now())`, [connection, org, owner]);
    await db.pool.query(`INSERT INTO mcp_audit_events(id,org_id,actor_id,source,outcome,trace_id,updated_at)
      VALUES($1,$2,$3,'oauth','denied',$4,now())`, [audit, org, owner, trace]);
    expect((await db.pool.query("SELECT to_regclass('mcp_access_tokens') name")).rows[0].name).toBeNull();

    await db.migrate();
    expect((await db.pool.query('SELECT enabled,version,max_token_age_days,allow_non_expiring_tokens FROM mcp_workspace_policies WHERE org_id=$1', [org])).rows)
      .toEqual([{ enabled: false, version: 7, max_token_age_days: 30, allow_non_expiring_tokens: false }]);
    expect((await db.pool.query('SELECT id,status,generation FROM mcp_oauth_connections WHERE org_id=$1', [org])).rows)
      .toEqual([{ id: connection, status: 'revoked', generation: 1 }]);
    expect((await db.pool.query('SELECT trace_id,outcome FROM mcp_audit_events WHERE org_id=$1', [org])).rows)
      .toEqual([{ trace_id: trace, outcome: 'denied' }]);
    expect((await db.pool.query(`SELECT to_regclass('mcp_access_tokens') token, to_regclass('mcp_workspace_approvals') approval`)).rows[0])
      .toEqual({ token: 'mcp_access_tokens', approval: 'mcp_workspace_approvals' });
  } finally {
    await db?.close();
    await rm(temp, { force: true, recursive: true });
  }
}, 180_000);

it.runIf(process.env.CHATBOT_DB_TEST === '1')('preserves a populated PAT table across the paired-grant migration', async () => {
  const temp = await mkdtemp('/tmp/zcrm-pat-upgrade-');
  const migrations = join(temp, 'migrations');
  const backend = fileURLToPath(new URL('../', import.meta.url));
  const added = '20261202001600_mcp_token_operation_grants';
  let db: Awaited<ReturnType<typeof createChatbotDb>> | undefined;
  try {
    await mkdir(migrations);
    const originals = join(backend, 'prisma', 'migrations');
    for (const entry of await readdir(originals, { withFileTypes: true })) {
      if (entry.name === 'migration_lock.toml' || (entry.isDirectory() && entry.name < added)) {
        await cp(join(originals, entry.name), join(migrations, entry.name), { recursive: true });
      }
    }
    const config = join(temp, 'prisma.config.ts');
    await writeFile(config, `export default { schema: ${JSON.stringify(join(backend, 'prisma/schema.prisma'))},
      migrations: { path: ${JSON.stringify(migrations)} }, datasource: { url: process.env.DATABASE_URL } };`);
    db = await createChatbotDb(config);
    const [org, owner, token, nick] = Array.from({ length: 4 }, () => randomUUID());
    await db.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES($1,$1,now())', [org]);
    const operation = 'GET /api/v1/conversations/:id';
    await db.pool.query(`INSERT INTO mcp_access_tokens(id,org_id,user_id,created_by,label,key_hash,fingerprint,
      scopes,tool_groups,tools,operations,zalo_account_ids,principal_type,principal_version,principal_scope_hash,issued_at,updated_at)
      VALUES($1,$2,$3,$3,'Legacy token','test-verifier','test-fingerprint',
      ARRAY['crm:read'],ARRAY['chat_read'],ARRAY['get_conversation'],ARRAY[$4],ARRAY[$5],'personal',0,'test-scope',now(),now())`,
    [token, org, owner, operation, nick]);
    await db.migrate();
    expect((await db.pool.query(`SELECT operations, operation_grants, issuer_scope_hash, tools, zalo_account_ids
      FROM mcp_access_tokens WHERE id=$1`, [token])).rows).toEqual([{
      operations: [operation], operation_grants: [], issuer_scope_hash: null, tools: ['get_conversation'], zalo_account_ids: [nick],
    }]);
    expect((await db.pool.query('SELECT combined_snapshot FROM mcp_access_tokens WHERE id=$1', [token])).rows)
      .toEqual([{ combined_snapshot: null }]);
    await expect(db.pool.query(`UPDATE mcp_access_tokens SET combined_snapshot='{"version":1}'::jsonb WHERE id=$1`, [token]))
      .rejects.toMatchObject({ code: '23514' });
    expect((await db.pool.query("SELECT to_regclass('mcp_token_templates')::text name")).rows)
      .toEqual([{ name: 'mcp_token_templates' }]);
  } finally {
    await db?.close();
    await rm(temp, { force: true, recursive: true });
  }
}, 180_000);
