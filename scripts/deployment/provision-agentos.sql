-- Run as the cluster administrator, connected to the postgres maintenance DB.
\set ON_ERROR_STOP on
SELECT pg_advisory_lock(hashtextextended('chatwork_agentos provisioning', 0));

-- Never adopt an unrelated role or database using the reserved name. Role
-- creation and its ownership marker commit atomically before CREATE DATABASE.
DO $$
DECLARE
  runtime_role pg_roles%ROWTYPE;
  db_owner oid;
BEGIN
  SELECT * INTO runtime_role FROM pg_roles WHERE rolname = 'chatwork_agentos';
  SELECT datdba INTO db_owner FROM pg_database WHERE datname = 'chatwork_agentos';
  IF runtime_role.oid IS NOT NULL AND (
    shobj_description(runtime_role.oid, 'pg_authid') IS DISTINCT FROM 'ChatWorkAI AgentOS runtime'
    OR runtime_role.rolsuper OR runtime_role.rolcreaterole OR runtime_role.rolcreatedb
    OR runtime_role.rolreplication OR runtime_role.rolbypassrls OR NOT runtime_role.rolcanlogin
    OR runtime_role.rolconnlimit <> 10
    OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = runtime_role.oid)
  ) THEN
    RAISE EXCEPTION 'Reserved AgentOS role is unmanaged or has unexpected privileges';
  END IF;
  IF db_owner IS NOT NULL AND db_owner IS DISTINCT FROM runtime_role.oid THEN
    RAISE EXCEPTION 'Reserved AgentOS database has an unexpected owner';
  END IF;
END $$;

BEGIN;
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatwork_agentos') AS create_role \gset
\if :create_role
  CREATE ROLE chatwork_agentos LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
    NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 10;
  COMMENT ON ROLE chatwork_agentos IS 'ChatWorkAI AgentOS runtime';
\endif
-- Copy data through psql's private input. An upgrade from a marked legacy role
-- and a rollback both install their target release's password in this transaction.
CREATE TEMP TABLE agentos_password_input (value text NOT NULL) ON COMMIT DROP;
\copy agentos_password_input FROM PROGRAM 'printenv AGENTOS_DB_PASSWORD'
DO $$
DECLARE
  supplied_password text;
BEGIN
  SELECT value INTO STRICT supplied_password FROM agentos_password_input;
  IF supplied_password !~ '^[a-zA-Z0-9._~-]{32,128}$' THEN
    RAISE EXCEPTION 'Invalid private AgentOS database credential';
  END IF;
  BEGIN
    EXECUTE format('ALTER ROLE chatwork_agentos PASSWORD %L', supplied_password);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Cannot set the dedicated AgentOS role credential';
  END;
END $$;
COMMIT;
SELECT NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'chatwork_agentos') AS create_db \gset
\if :create_db
  CREATE DATABASE chatwork_agentos OWNER chatwork_agentos;
\endif
REVOKE ALL ON DATABASE chatwork_agentos FROM PUBLIC;
