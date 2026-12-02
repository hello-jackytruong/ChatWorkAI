-- Apply with the migration role after validating the runtime role and application canary.
-- No migration invokes this file automatically. All changes are atomic and repeatable.
BEGIN;

-- SECURITY INVOKER keeps reference checks subject to the caller's policy. The separate
-- statement also handles self-referential foreign keys without recursive policy expansion.
CREATE OR REPLACE FUNCTION public.tenant_reference_visible(
  target regclass, target_column name, target_value text
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $body$
DECLARE
  visible boolean;
  value_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO STRICT value_type
    FROM pg_attribute a WHERE a.attrelid = target AND a.attname = target_column AND NOT a.attisdropped;
  EXECUTE format('SELECT EXISTS (
    SELECT 1 FROM %s WHERE %I = $1::%s AND org_id::text = current_setting(''app.current_org'', true)
  )', target, target_column, value_type)
    INTO visible USING target_value;
  RETURN visible;
END
$body$;

DO $body$
DECLARE
  item record;
  reference record;
  has_mismatch boolean;
  tenant_scope text;
  write_scope text;
  system_scope constant text := 'current_setting(''app.bypass_rls'', true) = ''on''';
BEGIN
  PERFORM set_config('app.bypass_rls', 'on', true);
  FOR item IN
    SELECT c.oid, c.oid::regclass AS relation, c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id'
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT a.attisdropped
     ORDER BY c.relname
  LOOP
    tenant_scope := format('%I.org_id::text = current_setting(''app.current_org'', true)', item.relname);
    write_scope := tenant_scope;

    FOR reference IN
      SELECT f.conname, f.confrelid::regclass AS relation, source.attname AS source_column, target.attname AS target_column
        FROM pg_constraint f
        JOIN pg_attribute source ON source.attrelid = f.conrelid AND source.attnum = f.conkey[1]
        JOIN pg_attribute target ON target.attrelid = f.confrelid AND target.attnum = f.confkey[1]
        JOIN pg_attribute target_org ON target_org.attrelid = f.confrelid AND target_org.attname = 'org_id'
       WHERE f.conrelid = item.oid AND f.contype = 'f'
         AND cardinality(f.conkey) = 1 AND NOT target_org.attisdropped
    LOOP
      EXECUTE format('SELECT EXISTS (
        SELECT 1 FROM %s src JOIN %s target ON src.%I = target.%I
        WHERE src.org_id IS DISTINCT FROM target.org_id
      )', item.relation, reference.relation, reference.source_column, reference.target_column) INTO has_mismatch;
      IF has_mismatch THEN
        RAISE EXCEPTION 'Tenant isolation preflight found inconsistent references: %.%', item.relation, reference.conname;
      END IF;

      write_scope := write_scope || format(
        ' AND (%1$I.%2$I IS NULL OR public.tenant_reference_visible(%3$L::regclass, %4$L, %1$I.%2$I::text))',
        item.relname, reference.source_column, reference.relation, reference.target_column);
    END LOOP;

    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', item.relation);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', item.relation);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', item.relation);
    EXECUTE format('DROP POLICY IF EXISTS chatbot_tenant ON %s', item.relation);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING ((%s) OR (%s)) WITH CHECK ((%s) OR (%s))',
      item.relation, system_scope, tenant_scope, system_scope, write_scope);
  END LOOP;
END
$body$;

-- Child tables inherit scope from every required tenant parent. Foreign keys alone
-- establish existence, which is independent of the tenant that owns the parent.
DO $body$
DECLARE
  child record;
  relation regclass;
  system_scope constant text := 'current_setting(''app.bypass_rls'', true) = ''on''';
BEGIN
  FOR child IN SELECT * FROM (VALUES
    ('refresh_tokens', 'EXISTS (SELECT 1 FROM public.users p WHERE p.id = refresh_tokens.user_id)'),
    ('zalo_account_access', 'EXISTS (SELECT 1 FROM public.zalo_accounts p WHERE p.id = zalo_account_access.zalo_account_id)
      AND EXISTS (SELECT 1 FROM public.users p WHERE p.id = zalo_account_access.user_id)'),
    ('messages', 'EXISTS (SELECT 1 FROM public.conversations p WHERE p.id = messages.conversation_id)
      AND (messages.replied_by_user_id IS NULL OR EXISTS (SELECT 1 FROM public.users p WHERE p.id = messages.replied_by_user_id))'),
    ('telegram_topic_map', 'EXISTS (SELECT 1 FROM public.conversations p WHERE p.id = telegram_topic_map.conversation_id)'),
    ('friend_tags', 'EXISTS (SELECT 1 FROM public.friends p WHERE p.id = friend_tags.friend_id)
      AND EXISTS (SELECT 1 FROM public.tags p WHERE p.id = friend_tags.tag_id)'),
    ('contact_tags', 'EXISTS (SELECT 1 FROM public.contacts p WHERE p.id = contact_tags.contact_id)
      AND EXISTS (SELECT 1 FROM public.tags p WHERE p.id = contact_tags.tag_id)'),
    ('user_preferences', 'EXISTS (SELECT 1 FROM public.users p WHERE p.id = user_preferences.user_id)'),
    ('note_reactions', 'EXISTS (SELECT 1 FROM public.notes p WHERE p.id = note_reactions.note_id)
      AND EXISTS (SELECT 1 FROM public.users p WHERE p.id = note_reactions.user_id)'),
    ('sync_logs', 'EXISTS (SELECT 1 FROM public.integrations p WHERE p.id = sync_logs.integration_id)'),
    ('message_reactions', 'EXISTS (SELECT 1 FROM public.messages p WHERE p.id = message_reactions.message_id)'),
    ('account_folder_members', 'EXISTS (SELECT 1 FROM public.account_folders p WHERE p.id = account_folder_members.folder_id)
      AND EXISTS (SELECT 1 FROM public.zalo_accounts p WHERE p.id = account_folder_members.zalo_account_id)'),
    ('sequence_steps', 'EXISTS (SELECT 1 FROM public.automation_sequences p WHERE p.id = sequence_steps.sequence_id)
      AND (sequence_steps.block_id IS NULL OR EXISTS (SELECT 1 FROM public.blocks p WHERE p.id = sequence_steps.block_id))'),
    ('customer_list_entries', 'EXISTS (SELECT 1 FROM public.customer_lists p WHERE p.id = customer_list_entries.customer_list_id)
      AND (customer_list_entries.contact_id IS NULL OR EXISTS (SELECT 1 FROM public.contacts p WHERE p.id = customer_list_entries.contact_id))'),
    ('care_session_events', 'EXISTS (SELECT 1 FROM public.care_sessions p WHERE p.id = care_session_events.session_id)'),
    ('department_members', 'EXISTS (SELECT 1 FROM public.departments p WHERE p.id = department_members.department_id)
      AND EXISTS (SELECT 1 FROM public.users p WHERE p.id = department_members.user_id)'),
    ('user_privacy_sessions', 'EXISTS (SELECT 1 FROM public.users p WHERE p.id = user_privacy_sessions.user_id)'),
    ('privacy_otp_tokens', 'EXISTS (SELECT 1 FROM public.users p WHERE p.id = privacy_otp_tokens.user_id)
      AND (privacy_otp_tokens.nick_id IS NULL OR EXISTS (SELECT 1 FROM public.zalo_accounts p WHERE p.id = privacy_otp_tokens.nick_id))'),
    ('friend_request_outbox', 'EXISTS (SELECT 1 FROM public.customer_list_entries p WHERE p.id = friend_request_outbox.customer_list_entry_id)
      AND EXISTS (SELECT 1 FROM public.zalo_accounts p WHERE p.id = friend_request_outbox.nick_id)
      AND EXISTS (SELECT 1 FROM public.contacts p WHERE p.id = friend_request_outbox.contact_id)'),
    ('customer_list_sale_assignments', 'EXISTS (SELECT 1 FROM public.customer_lists p WHERE p.id = customer_list_sale_assignments.customer_list_id)
      AND EXISTS (SELECT 1 FROM public.users p WHERE p.id = customer_list_sale_assignments.user_id)'),
    ('media_album_items', 'EXISTS (SELECT 1 FROM public.media_albums p WHERE p.id = media_album_items.album_id)
      AND EXISTS (SELECT 1 FROM public.media_assets p WHERE p.id = media_album_items.media_asset_id)')
  ) AS declarations(table_name, tenant_scope)
  LOOP
    relation := to_regclass(format('public.%I', child.table_name));
    IF relation IS NULL THEN CONTINUE; END IF;
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', relation);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING ((%s) OR (%s)) WITH CHECK ((%s) OR (%s))',
      relation, system_scope, child.tenant_scope, system_scope, child.tenant_scope);
  END LOOP;
END
$body$;

COMMIT;
