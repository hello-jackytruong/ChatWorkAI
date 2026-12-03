BEGIN;
ALTER TABLE chatbot_deliveries
  ADD COLUMN media_payload jsonb,
  ADD COLUMN media_receipt jsonb,
  ADD COLUMN call_started_at timestamptz,
  ADD COLUMN recovery_of text REFERENCES chatbot_deliveries(id) ON DELETE RESTRICT,
  ADD COLUMN recovery_index integer,
  ADD CONSTRAINT chatbot_delivery_recovery_shape CHECK (
    (recovery_of IS NULL AND recovery_index IS NULL) OR
    (recovery_of IS NOT NULL AND recovery_of <> id AND recovery_index IS NOT NULL AND recovery_index >= 0
      AND action_type IN ('image_album','file'))
  ),
  ADD CONSTRAINT chatbot_delivery_recovery_item UNIQUE(org_id,recovery_of,recovery_index),
  DROP CONSTRAINT chatbot_delivery_action_shape,
  ADD CONSTRAINT chatbot_delivery_action_shape CHECK (
    (action_type = 'text' AND media_payload IS NULL AND media_receipt IS NULL
      AND reaction_kind IS NULL AND target_message_id IS NULL AND reaction_actor_uid IS NULL AND reaction_receipt IS NULL)
    OR (action_type = 'reaction' AND media_payload IS NULL AND media_receipt IS NULL
      AND reaction_kind IS NOT NULL AND reaction_kind IN ('heart','like')
      AND target_message_id IS NOT NULL AND target_message_id = ANY(trigger_ids)
      AND text = '' AND kind = 'reply' AND remote_id IS NULL AND message_id IS NULL)
    OR (action_type IN ('image_album','file') AND kind = 'reply' AND text = ''
      AND reaction_kind IS NULL AND target_message_id IS NULL AND reaction_actor_uid IS NULL AND reaction_receipt IS NULL
      AND CASE WHEN jsonb_typeof(media_payload) = 'array' THEN
        jsonb_array_length(media_payload) BETWEEN 1 AND CASE WHEN action_type = 'file' THEN 1 ELSE 4 END
        ELSE false END)
  );
CREATE INDEX chatbot_delivery_media_conversation ON chatbot_deliveries (org_id,thread_id,updated_at)
  WHERE media_payload IS NOT NULL AND status IN ('queued','dispatching','unknown','accepted','delivered','read','partial');
COMMIT;
