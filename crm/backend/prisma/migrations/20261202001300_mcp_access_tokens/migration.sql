BEGIN;

ALTER TABLE "mcp_workspace_policies"
  ADD COLUMN "max_token_age_days" INTEGER NOT NULL DEFAULT 30 CHECK ("max_token_age_days" BETWEEN 1 AND 365),
  ADD COLUMN "allow_non_expiring_tokens" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE "mcp_access_tokens" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "user_id" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "key_hash" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "scopes" TEXT[] NOT NULL,
  "tool_groups" TEXT[] NOT NULL,
  "tools" TEXT[] NOT NULL,
  "operations" TEXT[] NOT NULL,
  "zalo_account_ids" TEXT[] NOT NULL,
  "principal_type" TEXT NOT NULL CHECK ("principal_type" IN ('personal','service')),
  "principal_version" INTEGER NOT NULL,
  "principal_scope_hash" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 0,
  "issued_at" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3),
  "last_used_at" TIMESTAMP(3),
  "revoked_at" TIMESTAMP(3),
  "revoked_reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "mcp_access_tokens_key_hash_key" ON "mcp_access_tokens"("key_hash");
CREATE INDEX "mcp_access_tokens_org_id_created_at_id_idx" ON "mcp_access_tokens"("org_id", "created_at" DESC, "id" DESC);
CREATE INDEX "mcp_access_tokens_org_id_user_id_created_at_id_idx" ON "mcp_access_tokens"("org_id", "user_id", "created_at" DESC, "id" DESC);
CREATE INDEX "mcp_access_tokens_org_id_revoked_at_expires_at_idx" ON "mcp_access_tokens"("org_id", "revoked_at", "expires_at");

CREATE POLICY tenant_isolation ON mcp_access_tokens
  USING (org_id = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on')
  WITH CHECK (org_id = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on');

DO $$ BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE mcp_access_tokens ENABLE ROW LEVEL SECURITY;
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE mcp_access_tokens FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

COMMIT;
