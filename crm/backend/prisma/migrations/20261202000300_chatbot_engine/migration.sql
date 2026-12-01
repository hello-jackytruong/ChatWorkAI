CREATE TABLE chatbot_sessions (
  id text PRIMARY KEY, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  principal_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assistant_id text NOT NULL, title text NOT NULL, created_at timestamptz(3) NOT NULL DEFAULT now(), UNIQUE(org_id,id)
);
CREATE INDEX chatbot_sessions_owner ON chatbot_sessions(org_id,principal_id,assistant_id,created_at DESC);
CREATE TABLE chatbot_runs (
  id text PRIMARY KEY, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  principal_id text NOT NULL, kind text NOT NULL CHECK(kind IN ('owner','customer','replay','simulation')),
  assistant_id text NOT NULL, revision_id text, bot_id text, bot_revision integer, account_id text, thread_id text,
  session_id text, origin_id text, batch_id text, mode text NOT NULL, permission text NOT NULL, trigger_ids jsonb NOT NULL,
  pins jsonb NOT NULL DEFAULT '[]', input text, text text, decision text NOT NULL DEFAULT 'running', reason text,
  created_at timestamptz(3) NOT NULL DEFAULT now(), finished_at timestamptz(3),
  UNIQUE(org_id,id), UNIQUE(org_id,batch_id), FOREIGN KEY(org_id,session_id) REFERENCES chatbot_sessions(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,origin_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_runs_history ON chatbot_runs(org_id,created_at DESC,id DESC);
CREATE INDEX chatbot_runs_thread ON chatbot_runs(org_id,thread_id,created_at DESC,id DESC);
CREATE INDEX chatbot_runs_session ON chatbot_runs(org_id,session_id,created_at,id);
CREATE TABLE chatbot_steps (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, org_id text NOT NULL, run_id text NOT NULL,
  kind text NOT NULL, name text NOT NULL, status text NOT NULL, detail jsonb NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  FOREIGN KEY(org_id,run_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_steps_timeline ON chatbot_steps(org_id,run_id,id);
CREATE TABLE chatbot_cases (
  id text PRIMARY KEY, org_id text NOT NULL, run_id text NOT NULL, principal_id text NOT NULL,
  expectation jsonb NOT NULL, created_at timestamptz(3) NOT NULL DEFAULT now(),
  FOREIGN KEY(org_id,run_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE
);
CREATE TABLE chatbot_quota_limits (
  org_id text PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE, bot_daily integer NOT NULL CHECK(bot_daily>=0)
);
CREATE TABLE chatbot_quota (
  id text PRIMARY KEY, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bucket date NOT NULL, timezone text NOT NULL, pool text NOT NULL CHECK(pool IN ('sales','bot')),
  state text NOT NULL CHECK(state IN ('reserved','used','released')), expires_at timestamptz NOT NULL
);
CREATE INDEX chatbot_quota_bucket ON chatbot_quota(org_id,bucket,pool,state);
-- Carry over usage at rollout. Creation dates on legacy suggestions are UTC timestamps.
INSERT INTO chatbot_quota(id,org_id,bucket,timezone,pool,state,expires_at)
SELECT 'legacy/'||s.id,s.org_id,
  ((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE CASE WHEN o.timezone ~ '^[+-][0-9]{2}:[0-9]{2}$'
    THEN 'UTC'||translate(o.timezone,'+-','-+') ELSE o.timezone END)::date,
  o.timezone,'sales','used',now()
FROM ai_suggestions s JOIN organizations o ON o.id=s.org_id WHERE s.created_at > (now() AT TIME ZONE 'UTC') - interval '2 days';
CREATE TABLE chatbot_operations (
  id text PRIMARY KEY, org_id text NOT NULL, run_id text NOT NULL, tool text NOT NULL,
  status text NOT NULL, detail jsonb NOT NULL, contact_id text, approved_by text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(org_id,run_id,tool), FOREIGN KEY(org_id,run_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE
);
ALTER TABLE chatbot_lessons ADD CONSTRAINT chatbot_lessons_run_fk FOREIGN KEY(org_id,run_id) REFERENCES chatbot_runs(org_id,id) ON DELETE CASCADE;
