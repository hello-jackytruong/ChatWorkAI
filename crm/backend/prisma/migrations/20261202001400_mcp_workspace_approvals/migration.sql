BEGIN;

CREATE TABLE "mcp_workspace_approvals" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "actor_id" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "binding_key" TEXT NOT NULL,
  "correlation_key" TEXT NOT NULL,
  "input_hash" TEXT NOT NULL,
  "provenance" JSONB NOT NULL,
  "method" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "tool" TEXT,
  "scope" TEXT NOT NULL,
  "resource_version" TEXT NOT NULL,
  "target_id" TEXT NOT NULL,
  "preview" JSONB,
  "payload" JSONB,
  "status" TEXT NOT NULL,
  "reason" TEXT,
  "approved_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "claimed_at" TIMESTAMP(3),
  "effect_started_at" TIMESTAMP(3)
);

CREATE UNIQUE INDEX "mcp_approval_binding_key" ON "mcp_workspace_approvals"("org_id", "actor_id", "binding_key", "correlation_key");
CREATE INDEX "mcp_approval_org_status_expiration" ON "mcp_workspace_approvals"("org_id", "status", "expires_at");
CREATE INDEX "mcp_approval_expiration" ON "mcp_workspace_approvals"("expires_at");

CREATE POLICY tenant_isolation ON mcp_workspace_approvals
  USING (org_id = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on')
  WITH CHECK (org_id = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on');

DO $$ BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE mcp_workspace_approvals ENABLE ROW LEVEL SECURITY;
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE mcp_workspace_approvals FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

COMMIT;
