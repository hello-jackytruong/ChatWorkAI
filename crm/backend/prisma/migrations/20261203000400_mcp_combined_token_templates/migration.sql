BEGIN;

ALTER TABLE mcp_access_tokens
  ADD COLUMN combined_snapshot JSONB,
  ADD COLUMN replacement_of TEXT,
  ADD COLUMN replacement_request_id TEXT,
  ADD CONSTRAINT mcp_combined_token_legacy_grants_empty CHECK (
    combined_snapshot IS NULL OR (
      jsonb_typeof(combined_snapshot) = 'object'
      AND cardinality(scopes) = 0 AND cardinality(tools) = 0
      AND cardinality(operations) = 0 AND cardinality(operation_grants) = 0
    )
  ),
  ADD CONSTRAINT mcp_token_replacement_complete CHECK (
    (replacement_of IS NULL AND replacement_request_id IS NULL) OR
    (combined_snapshot IS NOT NULL AND replacement_of IS NOT NULL AND replacement_request_id IS NOT NULL)
  );

CREATE UNIQUE INDEX mcp_token_replacement_request_key
  ON mcp_access_tokens (org_id, replacement_of, replacement_request_id);

CREATE TABLE mcp_token_templates (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  description TEXT NOT NULL,
  group_ids TEXT[] NOT NULL,
  include_tools TEXT[] NOT NULL,
  exclude_tools TEXT[] NOT NULL,
  required_tools TEXT[] NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL,
  archived_at TIMESTAMP(3)
);

CREATE UNIQUE INDEX mcp_token_templates_active_name_key
  ON mcp_token_templates (org_id, normalized_name) WHERE archived_at IS NULL;
CREATE INDEX mcp_token_templates_org_archive_name_idx
  ON mcp_token_templates (org_id, archived_at, name);

CREATE POLICY tenant_isolation ON mcp_token_templates
  USING (org_id = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on')
  WITH CHECK (org_id = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on');

DO $$ BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE mcp_token_templates ENABLE ROW LEVEL SECURITY;
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE mcp_token_templates FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

COMMIT;
