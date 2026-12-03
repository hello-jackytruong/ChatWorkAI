CREATE TABLE chatbot_media_publications (
  revision_id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id text NOT NULL,
  assistant_id text NOT NULL,
  account_id text,
  revision integer NOT NULL CHECK (revision > 0),
  state text NOT NULL CHECK (state IN ('published', 'revoked', 'replaced')),
  purpose text NOT NULL CHECK (purpose IN ('overview', 'product', 'schedule', 'price', 'program', 'review', 'file')),
  subject text NOT NULL,
  terms text[] NOT NULL,
  metadata jsonb NOT NULL,
  effective_from timestamptz(3) NOT NULL,
  effective_to timestamptz(3),
  published_at timestamptz(3) NOT NULL DEFAULT now(),
  published_by text NOT NULL,
  retired_at timestamptz(3),
  UNIQUE (org_id, revision_id),
  UNIQUE (org_id, id, revision),
  FOREIGN KEY (org_id, assistant_id) REFERENCES chatbot_assistants(org_id, id) ON DELETE CASCADE,
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CHECK ((state = 'published') = (retired_at IS NULL))
);
CREATE UNIQUE INDEX chatbot_media_publication_current ON chatbot_media_publications (org_id, id) WHERE state = 'published';
CREATE INDEX chatbot_media_publication_scope ON chatbot_media_publications (org_id, assistant_id, state, purpose, subject);
CREATE INDEX chatbot_media_publication_terms ON chatbot_media_publications USING gin (terms);

CREATE TABLE chatbot_media_publication_items (
  org_id text NOT NULL,
  revision_id text NOT NULL,
  asset_id text NOT NULL,
  blob_id text NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  required boolean NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (org_id, revision_id, asset_id),
  UNIQUE (org_id, revision_id, position),
  FOREIGN KEY (org_id, revision_id) REFERENCES chatbot_media_publications(org_id, revision_id) ON DELETE CASCADE
);

-- Asset/blob pins are deliberately retained as evidence when the library purges a source.
-- Use the installation's current RLS mode. The tenant-rls deployment script also discovers these tables.
DO $$
DECLARE tab text;
DECLARE enabled boolean;
DECLARE forced boolean;
BEGIN
  SELECT relrowsecurity, relforcerowsecurity INTO enabled, forced FROM pg_class WHERE oid = 'zalo_accounts'::regclass;
  FOREACH tab IN ARRAY ARRAY['chatbot_media_publications', 'chatbot_media_publication_items'] LOOP
    EXECUTE format('CREATE POLICY chatbot_tenant ON %I USING (org_id = current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true) = ''on'') WITH CHECK (org_id = current_setting(''app.current_org'',true) OR current_setting(''app.bypass_rls'',true) = ''on'')', tab);
    IF enabled THEN EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tab); END IF;
    IF forced THEN EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tab); END IF;
  END LOOP;
END $$;
