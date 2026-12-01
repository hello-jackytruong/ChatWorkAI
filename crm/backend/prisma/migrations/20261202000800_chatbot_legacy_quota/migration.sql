BEGIN;
-- Older application instances may insert suggestions after the engine migration's backfill.
-- Wait for outstanding inserts and make the trigger visible before admitting new writers.
LOCK TABLE ai_suggestions IN SHARE ROW EXCLUSIVE MODE;
SELECT set_config('app.bypass_rls', 'on', true);

CREATE FUNCTION chatbot_record_legacy_quota(s ai_suggestions) RETURNS void
LANGUAGE sql SET search_path FROM CURRENT AS $$
  INSERT INTO chatbot_quota(id,org_id,bucket,timezone,pool,state,expires_at)
  SELECT 'legacy/'||s.id, s.org_id,
    ((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE CASE WHEN o.timezone ~ '^[+-][0-9]{2}:[0-9]{2}$'
      THEN 'UTC'||translate(o.timezone,'+-','-+') ELSE o.timezone END)::date,
    o.timezone, 'sales', 'used', now()
  FROM organizations o
  WHERE o.id=s.org_id
    -- The deterministic sales handoff stores this audit payload without a provider call.
    AND NOT (s.conversation_id IS NULL AND s.type='reply_draft' AND starts_with(s.content,'{"kind":"sales_handoff",'))
    AND NOT EXISTS (
    -- New clients use their sales reservation ID as the suggestion ID.
    SELECT 1 FROM chatbot_quota q WHERE q.org_id=s.org_id AND q.pool='sales' AND q.id IN (s.id,'legacy/'||s.id)
  )
  ON CONFLICT (id) DO NOTHING;
$$;

CREATE FUNCTION chatbot_account_ai_suggestion() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM chatbot_record_legacy_quota(NEW);
  RETURN NEW;
END;
$$;
CREATE TRIGGER chatbot_account_ai_suggestion AFTER INSERT ON ai_suggestions
  FOR EACH ROW EXECUTE FUNCTION chatbot_account_ai_suggestion();

DO $$
BEGIN
  PERFORM chatbot_record_legacy_quota(s) FROM ai_suggestions s
    WHERE s.created_at > (now() AT TIME ZONE 'UTC') - interval '2 days';
END;
$$;
COMMIT;
