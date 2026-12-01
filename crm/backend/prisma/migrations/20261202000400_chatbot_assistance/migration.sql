CREATE TABLE chatbot_assistance (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, org_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('staff','friend')), bot_id text NOT NULL, bot_revision integer NOT NULL,
  account_id text NOT NULL, conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_id text NOT NULL, epoch integer NOT NULL, run_id text, trigger_ids text[] NOT NULL DEFAULT '{}',
  peer_id text, mode text NOT NULL CHECK(mode IN ('draft','auto')), question text NOT NULL,
  status text NOT NULL CHECK(status IN ('notice','proposed','queued','dispatching','unknown','pending','accepted','answered','expired','cancelled')),
  open boolean NOT NULL DEFAULT true, notify_owner boolean NOT NULL DEFAULT false,
  approved_by text, answer text, reply_remote_id text, request_remote_id text, attempt_id text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
  FOREIGN KEY(org_id,thread_id) REFERENCES chatbot_threads(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,account_id) REFERENCES chatbot_accounts(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,run_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE,
  UNIQUE(org_id,run_id)
);
CREATE UNIQUE INDEX chatbot_friend_request_active ON chatbot_assistance(org_id,account_id,peer_id) WHERE kind='friend' AND open;
CREATE INDEX chatbot_assistance_worker ON chatbot_assistance(org_id,account_id,status,created_at);
