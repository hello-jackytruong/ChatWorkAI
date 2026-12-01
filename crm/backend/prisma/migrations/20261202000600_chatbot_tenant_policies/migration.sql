-- Match the existing installation's RLS mode; do not change the role used by other CRM features.
DO $$
DECLARE
  tbl regclass;
  enabled boolean;
  forced boolean;
BEGIN
  SELECT relrowsecurity,relforcerowsecurity INTO enabled,forced FROM pg_class WHERE oid='zalo_accounts'::regclass;
  FOR tbl IN
    SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=current_schema() AND c.relkind='r' AND c.relname LIKE 'chatbot\_%' ESCAPE '\'
      AND EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='org_id' AND NOT a.attisdropped)
  LOOP
    EXECUTE format('CREATE POLICY chatbot_tenant ON %s USING (org_id=current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true)=''on'') WITH CHECK (org_id=current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true)=''on'')',tbl);
    IF enabled THEN EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',tbl); END IF;
    IF forced THEN EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY',tbl); END IF;
  END LOOP;
END $$;
