BEGIN;
ALTER TABLE "chatbot_bindings" DROP CONSTRAINT "chatbot_bindings_pkey",
  ADD PRIMARY KEY ("org_id", "account_id", "bot_id");
COMMIT;
