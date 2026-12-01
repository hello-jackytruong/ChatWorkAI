ALTER TABLE chatbot_document_versions ADD COLUMN source_url text;
CREATE UNIQUE INDEX chatbot_zalo_org_account_key ON zalo_accounts(org_id,id);
CREATE UNIQUE INDEX chatbot_conversation_scope_key ON conversations(org_id,zalo_account_id,id);
ALTER TABLE chatbot_documents
  ADD FOREIGN KEY(org_id,account_id) REFERENCES zalo_accounts(org_id,id) ON DELETE CASCADE,
  ADD FOREIGN KEY(org_id,account_id,thread_id) REFERENCES conversations(org_id,zalo_account_id,id) ON DELETE CASCADE;
ALTER TABLE chatbot_lessons
  ADD FOREIGN KEY(org_id,account_id) REFERENCES zalo_accounts(org_id,id) ON DELETE CASCADE,
  ADD FOREIGN KEY(org_id,account_id,thread_id) REFERENCES conversations(org_id,zalo_account_id,id) ON DELETE CASCADE;
ALTER TABLE chatbot_assistance ADD FOREIGN KEY(org_id,account_id,conversation_id) REFERENCES conversations(org_id,zalo_account_id,id) ON DELETE CASCADE;
