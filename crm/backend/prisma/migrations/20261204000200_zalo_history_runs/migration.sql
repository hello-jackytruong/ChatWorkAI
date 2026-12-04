BEGIN;
CREATE TABLE zalo_history_writers (
  account_id text PRIMARY KEY REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  write_token text NOT NULL
);
CREATE POLICY tenant_isolation ON zalo_history_writers
  USING (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on')
  WITH CHECK (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on');
CREATE TABLE zalo_history_runs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  request_key text NOT NULL,
  resume_of text,
  accepted_at timestamptz NOT NULL,
  finished_at timestamptz,
  status text NOT NULL CHECK (status IN ('pending','completed','partial','failed','interrupted')),
  code text,
  result jsonb,
  group_cursors jsonb NOT NULL DEFAULT '{}',
  CONSTRAINT zalo_history_runs_intent_key UNIQUE (org_id, account_id, actor_id, request_key)
);
CREATE INDEX zalo_history_runs_recent ON zalo_history_runs(org_id, account_id, accepted_at DESC, id);
CREATE TABLE zalo_history_recalls (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  message_id text NOT NULL,
  recalled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, message_id)
);
CREATE TABLE zalo_history_media (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  slot integer NOT NULL CHECK (slot >= 0 AND slot < 100),
  source_ciphertext text,
  status text NOT NULL CHECK (status IN ('pending','retryable','unavailable','expired','ready')),
  kind text NOT NULL,
  name text,
  size_bytes integer,
  mime_type text,
  storage_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, slot)
);
CREATE TABLE zalo_history_media_deletes (
  storage_key text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION queue_zalo_history_media_deletion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.storage_key IS NOT NULL THEN
    INSERT INTO zalo_history_media_deletes(storage_key) VALUES (OLD.storage_key) ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER zalo_history_media_queue_deletion AFTER DELETE ON zalo_history_media
  FOR EACH ROW EXECUTE FUNCTION queue_zalo_history_media_deletion();
CREATE FUNCTION revoke_recalled_zalo_history_media() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM zalo_history_media WHERE message_id = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER zalo_history_media_revoke_after_recall AFTER UPDATE OF is_deleted ON messages
  FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted)
  EXECUTE FUNCTION revoke_recalled_zalo_history_media();
CREATE INDEX zalo_history_media_pending ON zalo_history_media(org_id, account_id, status, created_at);
CREATE POLICY tenant_isolation ON zalo_history_media
  USING (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on')
  WITH CHECK (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on');
CREATE POLICY tenant_isolation ON zalo_history_recalls
  USING (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on')
  WITH CHECK (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on');
CREATE POLICY tenant_isolation ON zalo_history_runs
  USING (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on')
  WITH CHECK (org_id = current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true) = 'on');
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'zalo_accounts'::regclass) THEN
    ALTER TABLE zalo_history_writers ENABLE ROW LEVEL SECURITY;
    ALTER TABLE zalo_history_runs ENABLE ROW LEVEL SECURITY;
    ALTER TABLE zalo_history_recalls ENABLE ROW LEVEL SECURITY;
    ALTER TABLE zalo_history_media ENABLE ROW LEVEL SECURITY;
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'zalo_accounts'::regclass) THEN
    ALTER TABLE zalo_history_writers FORCE ROW LEVEL SECURITY;
    ALTER TABLE zalo_history_runs FORCE ROW LEVEL SECURITY;
    ALTER TABLE zalo_history_recalls FORCE ROW LEVEL SECURITY;
    ALTER TABLE zalo_history_media FORCE ROW LEVEL SECURITY;
  END IF;
END $$;
COMMIT;
