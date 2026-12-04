CREATE TYPE "CustomerCardSpendingStatus" AS ENUM ('UNKNOWN', 'NOT_SPENT', 'SPENT');

ALTER TABLE "customer_card_profiles"
  ADD COLUMN "spending_status" "CustomerCardSpendingStatus" NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN "spending_confirmed_at" TIMESTAMPTZ(6);

ALTER TABLE "customer_card_profiles" ADD CONSTRAINT "customer_card_spending_confirmation_check"
  CHECK (("spending_status" = 'UNKNOWN') = ("spending_confirmed_at" IS NULL));
