CREATE TABLE chatbot_replay_operations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  principal_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  origin_id text NOT NULL,
  case_id text,
  privacy_session_id text REFERENCES user_privacy_sessions(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('replay','case')),
  revision text NOT NULL CHECK (revision IN ('original','current')),
  status text NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted','running','completed','failed')),
  claim text,
  lease_until timestamptz(3),
  run_id text,
  result jsonb,
  error_code text,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  finished_at timestamptz(3),
  FOREIGN KEY (org_id, origin_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, run_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE,
  UNIQUE (org_id, principal_id, kind, idempotency_key)
);

CREATE INDEX chatbot_replay_operations_pending ON chatbot_replay_operations (org_id,created_at,id)
  WHERE status IN ('accepted','running');

CREATE POLICY chatbot_tenant ON chatbot_replay_operations
  USING (org_id=current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true)='on')
  WITH CHECK (org_id=current_setting('app.current_org',true) OR current_setting('app.bypass_rls',true)='on');

DO $$
DECLARE
  enabled boolean;
  forced boolean;
BEGIN
  SELECT relrowsecurity,relforcerowsecurity INTO enabled,forced
    FROM pg_class WHERE oid='zalo_accounts'::regclass;
  IF enabled THEN ALTER TABLE chatbot_replay_operations ENABLE ROW LEVEL SECURITY; END IF;
  IF forced THEN ALTER TABLE chatbot_replay_operations FORCE ROW LEVEL SECURITY; END IF;
END $$;
