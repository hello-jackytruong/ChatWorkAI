ALTER TABLE chatbot_deliveries
  ADD COLUMN approval_session_id TEXT,
  ADD COLUMN approval_token_version INTEGER;

ALTER TABLE chatbot_assistance
  ADD COLUMN approval_session_id TEXT,
  ADD COLUMN approval_token_version INTEGER;

ALTER TABLE chatbot_assistance
  ADD COLUMN assistant_revision_id TEXT;
