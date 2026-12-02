-- Run as the schema owner with psql -v ON_ERROR_STOP=1 -v runtime_role=<existing role>.
-- Create the password through the database administrator's credential manager separately.
BEGIN;
SELECT set_config('app.runtime_role_to_grant', :'runtime_role', true);

DO $body$
DECLARE
  runtime name := current_setting('app.runtime_role_to_grant');
  runtime_oid oid;
  relation record;
BEGIN
  SELECT oid INTO runtime_oid FROM pg_roles
   WHERE rolname = runtime AND rolcanlogin
     AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication);
  IF runtime_oid IS NULL THEN
    RAISE EXCEPTION 'Runtime role must already exist with login and restricted privileges';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
       AND pg_has_role(runtime_oid, oid, 'MEMBER')
  ) OR has_schema_privilege(runtime_oid, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Runtime role may assume a privileged role or create schema objects';
  END IF;

  IF pg_has_role(runtime_oid, (SELECT datdba FROM pg_database WHERE datname = current_database()), 'MEMBER') THEN
    RAISE EXCEPTION 'Runtime role must be separate from the database owner';
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), runtime);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime);
  FOR relation IN
    SELECT c.oid::regclass AS table, c.relkind, c.relowner
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','S')
  LOOP
    IF pg_has_role(runtime_oid, relation.relowner, 'MEMBER') THEN
      RAISE EXCEPTION 'Runtime role may become owner of %', relation.table;
    END IF;
    IF relation.table = to_regclass('public._prisma_migrations') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %s FROM %I', relation.table, runtime);
      IF has_table_privilege(runtime_oid, relation.table, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
        RAISE EXCEPTION 'Runtime role may access migration bookkeeping through inherited grants';
      END IF;
    ELSIF relation.relkind = 'S' THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO %I', relation.table, runtime);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s TO %I', relation.table, runtime);
    END IF;
  END LOOP;
END
$body$;

COMMIT;
