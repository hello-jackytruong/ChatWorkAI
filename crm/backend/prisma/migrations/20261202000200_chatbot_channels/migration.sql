CREATE TABLE chatbot_accounts (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL, external_id text NOT NULL, zalo_account_id text UNIQUE REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  UNIQUE (org_id,id), UNIQUE(org_id,kind,external_id)
);
CREATE TABLE chatbot_bots (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL, name text NOT NULL, avatar text, enabled boolean NOT NULL DEFAULT false,
  mode text NOT NULL DEFAULT 'human' CHECK(mode IN ('human','draft','auto')), revision int NOT NULL DEFAULT 1,
  config jsonb NOT NULL, archived boolean NOT NULL DEFAULT false, enabled_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
  principal_id text NOT NULL REFERENCES users(id), UNIQUE (org_id,id),
  FOREIGN KEY (org_id,assistant_id) REFERENCES chatbot_assistants(org_id,id)
);
CREATE TABLE chatbot_bot_revisions (
  org_id text NOT NULL, bot_id text NOT NULL, revision int NOT NULL, snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id,revision), FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE
);
CREATE TABLE chatbot_bindings (
  org_id text NOT NULL, account_id text PRIMARY KEY, bot_id text NOT NULL,
  FOREIGN KEY(org_id,account_id) REFERENCES chatbot_accounts(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_bindings_bot ON chatbot_bindings(bot_id);
CREATE TABLE chatbot_threads (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, org_id text NOT NULL, account_id text NOT NULL, external_id text NOT NULL,
  conversation_id text UNIQUE REFERENCES conversations(id) ON DELETE SET NULL, redirect_id text REFERENCES chatbot_threads(id),
  mode_override text CHECK(mode_override IN ('human','draft','auto')), epoch int NOT NULL DEFAULT 0, hold_until timestamptz,
  hold_kind text, hold_owner text, ready_at timestamptz, lease_until timestamptz, claim text, batch_started_at timestamptz,
  UNIQUE(org_id,id), UNIQUE(org_id,account_id,external_id),
  FOREIGN KEY(org_id,account_id) REFERENCES chatbot_accounts(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_threads_due ON chatbot_threads(account_id,ready_at) WHERE ready_at IS NOT NULL;
CREATE TABLE chatbot_ingress (
  seq bigserial PRIMARY KEY, org_id text NOT NULL, thread_id text NOT NULL, bot_id text NOT NULL, message_id text NOT NULL,
  remote_id text NOT NULL, bot_revision int NOT NULL, metadata jsonb NOT NULL DEFAULT '{}',
  covered boolean NOT NULL DEFAULT false, observed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (thread_id,remote_id), FOREIGN KEY(org_id,thread_id) REFERENCES chatbot_threads(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_ingress_batch ON chatbot_ingress(thread_id,seq) WHERE NOT covered;
CREATE TABLE chatbot_drafts (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, org_id text NOT NULL, thread_id text NOT NULL, account_id text NOT NULL,
  conversation_id text NOT NULL, bot_id text NOT NULL, run_id text NOT NULL, original_text text NOT NULL, text text NOT NULL,
  message_ids text[] NOT NULL, epoch int NOT NULL, revision int NOT NULL DEFAULT 1, bot_revision int NOT NULL, status text NOT NULL DEFAULT 'draft',
  approved_by text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(org_id,id), UNIQUE(run_id),
  FOREIGN KEY(org_id,thread_id) REFERENCES chatbot_threads(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE
);
ALTER TABLE chatbot_lessons ADD CONSTRAINT chatbot_lesson_draft_origin FOREIGN KEY(org_id,draft_id) REFERENCES chatbot_drafts(org_id,id);
CREATE TABLE chatbot_deliveries (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, org_id text NOT NULL, thread_id text NOT NULL, bot_id text NOT NULL, run_id text NOT NULL,
  account_id text NOT NULL, chat_thread_id text NOT NULL, epoch int NOT NULL, bot_revision int NOT NULL, text text NOT NULL,
  trigger_ids text[] NOT NULL, status text NOT NULL DEFAULT 'queued', kind text NOT NULL DEFAULT 'reply', approved_by text,
  reconciled_by text, reconciled_at timestamptz, reconciliation_note text,
  attempt_id text, remote_id text, message_id text, reason text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(org_id,run_id,kind), FOREIGN KEY(org_id,chat_thread_id) REFERENCES chatbot_threads(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_deliveries_pending ON chatbot_deliveries(account_id,created_at) WHERE status IN ('queued','dispatching','unknown');
CREATE TABLE chatbot_pending_chats (
  org_id text NOT NULL,bot_id text NOT NULL,account_id text NOT NULL,chat_id text NOT NULL,is_group boolean NOT NULL,name text NOT NULL,
  call_count int NOT NULL DEFAULT 0,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(bot_id,account_id,chat_id),
  FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE
);
CREATE TABLE chatbot_judge_cases (
  org_id text NOT NULL,bot_id text NOT NULL,conversation_id text NOT NULL,run_id text NOT NULL,verdict text NOT NULL CHECK(verdict IN ('missed','intruded')),
  reviewed_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(bot_id,run_id),
  FOREIGN KEY(org_id,bot_id) REFERENCES chatbot_bots(org_id,id) ON DELETE CASCADE
);

CREATE TABLE chatbot_manual_sends (
  org_id text NOT NULL,thread_id text NOT NULL,client_key text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(thread_id,client_key), FOREIGN KEY(org_id,thread_id) REFERENCES chatbot_threads(org_id,id) ON DELETE CASCADE
);
