BEGIN;

ALTER TABLE "group_members"
  ADD COLUMN "left_at" TIMESTAMP(3),
  ADD COLUMN "is_owner" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "group_rosters" (
  "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "zalo_account_id" TEXT NOT NULL REFERENCES "zalo_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "group_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'stale',
  "revision" INTEGER NOT NULL DEFAULT 0,
  "last_attempt_at" TIMESTAMP(3),
  "completed_at" TIMESTAMP(3),
  "snapshot_at" TIMESTAMP(3),
  "profiles_retry_at" TIMESTAMP(3),
  "event_at" TIMESTAMP(3),
  "lease_until" TIMESTAMP(3),
  PRIMARY KEY ("zalo_account_id", "group_id")
);

-- Follow installations that have already enabled tenant RLS.
CREATE POLICY tenant_isolation ON "group_rosters"
  USING ("org_id" = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on')
  WITH CHECK ("org_id" = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on');
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'zalo_accounts'::regclass) THEN
    ALTER TABLE "group_rosters" ENABLE ROW LEVEL SECURITY;
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'zalo_accounts'::regclass) THEN
    ALTER TABLE "group_rosters" FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

COMMIT;
