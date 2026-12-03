BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TYPE "CustomerCardStatus" AS ENUM ('SUBMITTED', 'NEEDS_INFO', 'APPROVED', 'REJECTED');

SET LOCAL lock_timeout = '5s';

CREATE TABLE "card_products" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "name" TEXT NOT NULL,
  "activation_days" INTEGER NOT NULL DEFAULT 30 CHECK (activation_days BETWEEN 0 AND 3650),
  "annual_fee_waiver_months" INTEGER NOT NULL DEFAULT 0 CHECK (annual_fee_waiver_months BETWEEN 0 AND 1200),
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "card_products_org_id_id_key" ON "card_products" ("org_id", "id");
CREATE UNIQUE INDEX "card_products_org_id_name_key" ON "card_products" ("org_id", "name");

CREATE TABLE "customer_card_profiles" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "contact_id" TEXT NOT NULL,
  "company" TEXT,
  "cccd_last6" TEXT CHECK (cccd_last6 ~ '^[0-9]{6}$'),
  "card_product_id" TEXT,
  "credit_limit" BIGINT CHECK (credit_limit BETWEEN 0 AND 9007199254740991),
  "submitted_on" DATE,
  "approved_on" DATE,
  "issued_on" DATE,
  "activated_on" DATE,
  "status" "CustomerCardStatus" NOT NULL DEFAULT 'SUBMITTED',
  "activation_days" INTEGER NOT NULL DEFAULT 30 CHECK (activation_days BETWEEN 0 AND 3650),
  "annual_fee_waiver_months" INTEGER CHECK (annual_fee_waiver_months BETWEEN 0 AND 1200),
  "activation_due_on" DATE GENERATED ALWAYS AS (approved_on + activation_days) STORED,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "customer_card_profiles_org_id_contact_id_fkey"
    FOREIGN KEY ("org_id", "contact_id") REFERENCES "contacts" ("org_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "customer_card_profiles_org_id_card_product_id_fkey"
    FOREIGN KEY ("org_id", "card_product_id") REFERENCES "card_products" ("org_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "customer_card_profiles_dates_check" CHECK (
    (approved_on IS NOT NULL OR (status <> 'APPROVED' AND issued_on IS NULL AND activated_on IS NULL))
    AND submitted_on <= approved_on IS NOT FALSE
    AND approved_on <= issued_on IS NOT FALSE
    AND approved_on <= activated_on IS NOT FALSE
    AND issued_on <= activated_on IS NOT FALSE
  )
);

CREATE UNIQUE INDEX "customer_card_profiles_contact_id_key" ON "customer_card_profiles" ("contact_id");
CREATE UNIQUE INDEX "customer_card_profiles_org_id_contact_id_key" ON "customer_card_profiles" ("org_id", "contact_id");
CREATE INDEX "customer_card_profiles_org_id_cccd_last6_idx" ON "customer_card_profiles" ("org_id", "cccd_last6");
CREATE INDEX "customer_card_profiles_org_id_card_product_id_idx" ON "customer_card_profiles" ("org_id", "card_product_id");
CREATE INDEX "customer_card_profiles_org_id_activation_due_on_idx" ON "customer_card_profiles" ("org_id", "activation_due_on");
CREATE INDEX "customer_card_profiles_org_id_created_at_id_idx" ON "customer_card_profiles" ("org_id", "created_at", "id");

-- Acquire the same row lock Contact changes need. A new row version also makes a
-- competing writer at stronger isolation retry instead of reading an older profile snapshot.
CREATE FUNCTION customer_card_profile_require_contact_phone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE contacts SET phone_normalized = phone_normalized
  WHERE id = NEW.contact_id AND org_id = NEW.org_id
    AND merged_into IS NULL AND phone_normalized IS NOT NULL AND length(btrim(phone)) > 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Card profile requires an active Contact with a primary phone' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER customer_card_profiles_require_contact_phone
BEFORE INSERT OR UPDATE OF org_id, contact_id ON customer_card_profiles
FOR EACH ROW EXECUTE FUNCTION customer_card_profile_require_contact_phone();

CREATE FUNCTION contact_preserve_card_profile() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM customer_card_profiles WHERE org_id = OLD.org_id AND contact_id = OLD.id) THEN
    -- Older clients could clear the canonical value when omitting the raw phone.
    IF NEW.merged_into IS NULL AND NEW.phone_normalized IS NULL
      AND OLD.phone_normalized IS NOT NULL AND NEW.phone IS NOT DISTINCT FROM OLD.phone
    THEN
      NEW.phone_normalized := OLD.phone_normalized;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Contact with a card profile must keep its primary phone and cannot be merged as a secondary'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER contacts_preserve_card_profile
BEFORE UPDATE OF phone, phone_normalized, merged_into ON contacts
FOR EACH ROW
WHEN (
  (NEW.merged_into IS NOT NULL OR NEW.phone_normalized IS NULL OR NEW.phone IS NULL OR length(btrim(NEW.phone)) = 0)
  AND (OLD.phone IS DISTINCT FROM NEW.phone OR OLD.phone_normalized IS DISTINCT FROM NEW.phone_normalized OR OLD.merged_into IS DISTINCT FROM NEW.merged_into)
)
EXECUTE FUNCTION contact_preserve_card_profile();

-- Match the installation's tenant isolation mode, as for the chatbot tables.
DO $$
DECLARE
  tbl regclass;
  enabled boolean;
  forced boolean;
BEGIN
  SELECT relrowsecurity, relforcerowsecurity INTO enabled, forced FROM pg_class WHERE oid = 'zalo_accounts'::regclass;
  FOREACH tbl IN ARRAY ARRAY['card_products'::regclass, 'customer_card_profiles'::regclass]
  LOOP
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (org_id=current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true)=''on'') WITH CHECK (org_id=current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true)=''on'')', tbl);
    IF enabled THEN EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl); END IF;
    IF forced THEN EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl); END IF;
  END LOOP;
END $$;

COMMIT;
