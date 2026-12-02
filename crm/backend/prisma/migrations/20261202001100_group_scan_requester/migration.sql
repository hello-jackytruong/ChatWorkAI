ALTER TABLE "group_scans" ADD COLUMN "requested_by_id" TEXT;
CREATE INDEX "group_scans_state_id_idx" ON "group_scans" ("state", "id");
