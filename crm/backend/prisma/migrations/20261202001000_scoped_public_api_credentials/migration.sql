BEGIN;

CREATE TABLE "public_api_credentials" (
    "id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "scopes" TEXT[] NOT NULL,
    "contact_ids" TEXT[] NOT NULL,
    "conversation_ids" TEXT[] NOT NULL,
    "appointment_ids" TEXT[] NOT NULL,
    "zalo_account_ids" TEXT[] NOT NULL,
    "delegated_user_id" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "public_api_credentials_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "public_api_credentials_org_id_fkey" FOREIGN KEY ("org_id")
        REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "public_api_credentials_key_hash_key" ON "public_api_credentials"("key_hash");
CREATE INDEX "public_api_credentials_org_id_created_at_idx" ON "public_api_credentials"("org_id", "created_at");

-- Match the tenant protection already applied to the installation's settings table.
CREATE POLICY tenant_isolation ON "public_api_credentials"
  USING ("org_id" = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on')
  WITH CHECK ("org_id" = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on');
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE "public_api_credentials" ENABLE ROW LEVEL SECURITY;
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.app_settings'::regclass) THEN
    ALTER TABLE "public_api_credentials" FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

COMMIT;
