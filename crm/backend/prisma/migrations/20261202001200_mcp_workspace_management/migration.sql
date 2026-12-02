BEGIN;

ALTER TABLE "chatbot_replay_operations" ADD COLUMN "mcp_provenance" JSONB;
ALTER TABLE "group_scans" ADD COLUMN "mcp_provenance" JSONB;
ALTER TABLE "chatbot_deliveries" ADD COLUMN "mcp_provenance" JSONB;
ALTER TABLE "chatbot_assistance" ADD COLUMN "mcp_provenance" JSONB;

CREATE TABLE "mcp_workspace_policies" (
  "org_id" TEXT PRIMARY KEY REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "enabled" BOOLEAN NOT NULL DEFAULT TRUE,
  "version" INTEGER NOT NULL DEFAULT 0,
  "updated_by" TEXT NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL
);

CREATE TABLE "mcp_oauth_connections" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "user_id" TEXT NOT NULL,
  "issuer" TEXT NOT NULL,
  "grant_id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "scopes" TEXT[] NOT NULL,
  "status" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 0,
  "consented_at" TIMESTAMP(3),
  "connected_at" TIMESTAMP(3),
  "last_used_at" TIMESTAMP(3),
  "expires_at" TIMESTAMP(3),
  "revoked_at" TIMESTAMP(3),
  "cleaned_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "mcp_oauth_connections_issuer_grant_id_key" ON "mcp_oauth_connections"("issuer", "grant_id");
CREATE INDEX "mcp_oauth_connections_org_id_created_at_id_idx" ON "mcp_oauth_connections"("org_id", "created_at" DESC, "id" DESC);
CREATE INDEX "mcp_oauth_connections_org_id_user_id_created_at_id_idx" ON "mcp_oauth_connections"("org_id", "user_id", "created_at" DESC, "id" DESC);
CREATE INDEX "mcp_oauth_connections_issuer_cleaned_at_revoked_at_idx" ON "mcp_oauth_connections"("issuer", "cleaned_at", "revoked_at");

CREATE TABLE "mcp_audit_events" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "actor_id" TEXT,
  "source" TEXT NOT NULL,
  "client_id" TEXT,
  "connection_id" TEXT,
  "tool" TEXT,
  "operation" TEXT,
  "outcome" TEXT NOT NULL,
  "trace_id" TEXT NOT NULL,
  "reason" TEXT,
  "duration_ms" INTEGER,
  "details" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "mcp_audit_events_org_id_trace_id_key" ON "mcp_audit_events"("org_id", "trace_id");
CREATE INDEX "mcp_audit_events_created_at_idx" ON "mcp_audit_events"("created_at");
CREATE INDEX "mcp_audit_events_org_id_created_at_id_idx" ON "mcp_audit_events"("org_id", "created_at" DESC, "id" DESC);
CREATE INDEX "mcp_audit_events_org_id_actor_id_created_at_id_idx" ON "mcp_audit_events"("org_id", "actor_id", "created_at" DESC, "id" DESC);

DO $$
DECLARE
  resource TEXT;
BEGIN
  FOREACH resource IN ARRAY ARRAY['mcp_workspace_policies','mcp_oauth_connections','mcp_audit_events'] LOOP
    EXECUTE format('CREATE POLICY tenant_isolation ON %I
      USING (org_id = current_setting(''app.current_org'', true) OR current_setting(''app.bypass_rls'', true) = ''on'')
      WITH CHECK (org_id = current_setting(''app.current_org'', true) OR current_setting(''app.bypass_rls'', true) = ''on'')', resource);
    IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', resource);
    END IF;
    IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', resource);
    END IF;
  END LOOP;
END $$;

COMMIT;
