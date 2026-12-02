CREATE TABLE chatbot_mcp_secrets (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  endpoint text NOT NULL,
  ciphertext text,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  revoked_at timestamptz(3),
  UNIQUE (org_id,id),
  CHECK ((ciphertext IS NULL) = (revoked_at IS NOT NULL))
);

CREATE TABLE chatbot_mcp_connections (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  endpoint text NOT NULL,
  secret_ref text,
  read_only_tools text[] NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1,
  FOREIGN KEY (org_id,secret_ref) REFERENCES chatbot_mcp_secrets(org_id,id)
);

CREATE INDEX chatbot_mcp_connections_org ON chatbot_mcp_connections (org_id,id);

CREATE TABLE chatbot_mcp_check_quota (
  org_id text PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  bucket timestamptz(3) NOT NULL,
  attempts integer NOT NULL
);

DO $$
DECLARE
  name text;
  enabled boolean;
  forced boolean;
BEGIN
  SELECT relrowsecurity,relforcerowsecurity INTO enabled,forced
    FROM pg_class WHERE oid='zalo_accounts'::regclass;
  FOREACH name IN ARRAY ARRAY['chatbot_mcp_secrets','chatbot_mcp_connections','chatbot_mcp_check_quota'] LOOP
    EXECUTE format('CREATE POLICY chatbot_tenant ON %I
      USING (org_id=current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true)=''on'')
      WITH CHECK (org_id=current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true)=''on'')',name);
    IF enabled THEN EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',name); END IF;
    IF forced THEN EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',name); END IF;
  END LOOP;
END $$;

ALTER TABLE chatbot_replay_operations
  ADD COLUMN draft_snapshot jsonb,
  DROP CONSTRAINT chatbot_replay_operations_kind_check,
  DROP CONSTRAINT chatbot_replay_operations_revision_check,
  ADD CONSTRAINT chatbot_replay_operations_kind_check CHECK (kind IN ('replay','case','draft')),
  ADD CONSTRAINT chatbot_replay_operations_revision_check
    CHECK ((kind='draft' AND revision='draft' AND draft_snapshot IS NOT NULL) OR
      (kind<>'draft' AND revision IN ('original','current') AND draft_snapshot IS NULL));

ALTER TABLE chatbot_runs
  DROP CONSTRAINT chatbot_runs_kind_check,
  ADD CONSTRAINT chatbot_runs_kind_check CHECK (kind IN ('owner','customer','simulation','replay','draft_trial'));
