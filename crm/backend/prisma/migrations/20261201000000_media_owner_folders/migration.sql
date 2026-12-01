BEGIN;

-- Reserve the first dated key even for attachments without a library asset.
CREATE TABLE "media_storage_keys" (
    "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "owner_folder" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "object_key" TEXT NOT NULL,
    PRIMARY KEY ("org_id", "owner_folder", "content_hash")
);

-- Match the existing installation's optional tenant RLS rollout.
CREATE POLICY tenant_isolation ON "media_storage_keys"
  USING ("org_id" = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on')
  WITH CHECK ("org_id" = current_setting('app.current_org', true) OR current_setting('app.bypass_rls', true) = 'on');
DO $$
BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'media_blobs'::regclass) THEN
    ALTER TABLE "media_storage_keys" ENABLE ROW LEVEL SECURITY;
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'media_blobs'::regclass) THEN
    ALTER TABLE "media_storage_keys" FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

SET LOCAL app.bypass_rls = 'on';
ALTER TABLE "media_blobs" ADD COLUMN "owner_folder" TEXT;
UPDATE "media_blobs" b
SET "owner_folder" = COALESCE('users/' || a."owner_user_id", 'shared')
FROM "media_assets" a WHERE a."id" = b."asset_id";
-- The deployment runs migrations while the previous binary can still insert blobs.
CREATE FUNCTION media_blob_fill_owner_folder() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    SELECT COALESCE('users/' || a.owner_user_id, 'shared') INTO STRICT NEW.owner_folder
    FROM media_assets a WHERE a.id = NEW.asset_id AND a.org_id = NEW.org_id;
    RETURN NEW;
END;
$$;
CREATE TRIGGER media_blob_owner_on_legacy_insert BEFORE INSERT ON media_blobs
    FOR EACH ROW WHEN (NEW.owner_folder IS NULL) EXECUTE FUNCTION media_blob_fill_owner_folder();
ALTER TABLE "media_blobs" ALTER COLUMN "owner_folder" SET NOT NULL;
CREATE UNIQUE INDEX "media_blobs_org_id_owner_folder_content_hash_key"
    ON "media_blobs" ("org_id", "owner_folder", "content_hash");
DROP INDEX "media_blobs_org_id_content_hash_key";

COMMIT;
