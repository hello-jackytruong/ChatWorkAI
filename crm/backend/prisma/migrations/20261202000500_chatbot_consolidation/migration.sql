CREATE TABLE chatbot_conversation_aliases (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  original_id text PRIMARY KEY, external_id text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  UNIQUE(org_id,account_id,external_id)
);
CREATE INDEX chatbot_aliases_canonical ON chatbot_conversation_aliases(org_id,account_id,conversation_id);
CREATE TABLE chatbot_message_aliases (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  original_id text PRIMARY KEY, message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  source_hash text
);
CREATE INDEX chatbot_message_aliases_target ON chatbot_message_aliases(org_id,account_id,message_id);
ALTER TABLE chatbot_runs ADD COLUMN original_thread_id text;
ALTER TABLE chatbot_documents ADD COLUMN original_thread_id text;
ALTER TABLE chatbot_lessons ADD COLUMN original_thread_id text;
