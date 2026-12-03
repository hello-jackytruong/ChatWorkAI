BEGIN;
ALTER TABLE chatbot_runs ADD COLUMN reply_plan jsonb;
ALTER TABLE chatbot_drafts ADD COLUMN original_plan jsonb, ADD COLUMN edited_plan jsonb;

ALTER TABLE chatbot_deliveries
  DROP CONSTRAINT chatbot_deliveries_org_id_run_id_kind_key,
  ADD COLUMN position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  ADD COLUMN action_type text NOT NULL DEFAULT 'text',
  ADD COLUMN reaction_kind text,
  ADD COLUMN target_message_id text,
  ADD COLUMN attempt_started_at timestamptz,
  ADD COLUMN reaction_actor_uid text,
  ADD COLUMN reaction_receipt jsonb,
  ADD CONSTRAINT chatbot_delivery_action_shape CHECK (
    (action_type = 'text' AND reaction_kind IS NULL AND target_message_id IS NULL
      AND reaction_actor_uid IS NULL AND reaction_receipt IS NULL)
    OR (action_type = 'reaction' AND reaction_kind IS NOT NULL AND reaction_kind IN ('heart','like')
      AND target_message_id IS NOT NULL AND target_message_id = ANY(trigger_ids)
      AND text = '' AND kind = 'reply' AND remote_id IS NULL AND message_id IS NULL)
  ),
  ADD CONSTRAINT chatbot_delivery_position_key UNIQUE(org_id, run_id, kind, position);
CREATE INDEX chatbot_delivery_thread_unresolved ON chatbot_deliveries(org_id,chat_thread_id)
  WHERE status IN ('dispatching','unknown');
CREATE INDEX chatbot_delivery_queued_order ON chatbot_deliveries(org_id,account_id,created_at,id)
  WHERE status='queued';
COMMIT;
