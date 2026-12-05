BEGIN;
SELECT set_config('app.bypass_rls', 'on', true);

CREATE TYPE "CustomerCardLifecycle" AS ENUM ('ISSUED', 'SPENT', 'CANCELLED');

ALTER TABLE "customer_card_profiles"
  ADD COLUMN "note" TEXT,
  ADD COLUMN "card_status_override" "CustomerCardLifecycle",
  ADD COLUMN "spend_due_on" DATE GENERATED ALWAYS AS (issued_on + 28) STORED,
  ADD COLUMN "cancel_due_on" DATE GENERATED ALWAYS AS ((issued_on + INTERVAL '6 months')::date) STORED,
  DROP CONSTRAINT "customer_card_profiles_dates_check",
  ADD CONSTRAINT "customer_card_profiles_legacy_dates_check" CHECK (
    (approved_on IS NOT NULL OR (status <> 'APPROVED' AND activated_on IS NULL))
    AND (submitted_on <= approved_on) IS NOT FALSE
    AND (approved_on <= activated_on) IS NOT FALSE
  );

UPDATE "customer_card_profiles"
SET "card_status_override" = 'SPENT'
WHERE "spending_status" = 'SPENT';

DROP INDEX "customer_card_profiles_contact_id_key";
DROP INDEX "customer_card_profiles_org_id_contact_id_key";
CREATE INDEX "customer_card_profiles_org_id_contact_id_idx" ON "customer_card_profiles" ("org_id", "contact_id");
CREATE INDEX "customer_card_profiles_org_id_card_status_override_idx" ON "customer_card_profiles" ("org_id", "card_status_override");
CREATE INDEX "customer_card_profiles_org_id_issued_on_idx" ON "customer_card_profiles" ("org_id", "issued_on");
CREATE INDEX "customer_card_profiles_org_id_spend_due_on_idx" ON "customer_card_profiles" ("org_id", "spend_due_on");
CREATE INDEX "customer_card_profiles_org_id_cancel_due_on_idx" ON "customer_card_profiles" ("org_id", "cancel_due_on");

COMMIT;
