CREATE TABLE chatbot_assistants (
  id text PRIMARY KEY, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1, archived boolean NOT NULL DEFAULT false,
  draft jsonb NOT NULL, published_revision_id text, UNIQUE(org_id,id)
);
CREATE TABLE chatbot_assistant_revisions (
  id text PRIMARY KEY, org_id text NOT NULL, assistant_id text NOT NULL, revision integer NOT NULL,
  payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), created_by text NOT NULL,
  UNIQUE(org_id,id), UNIQUE(assistant_id,revision), UNIQUE(org_id,assistant_id,id),
  FOREIGN KEY(org_id,assistant_id) REFERENCES chatbot_assistants(org_id,id) ON DELETE CASCADE
);
ALTER TABLE chatbot_assistants ADD FOREIGN KEY(org_id,id,published_revision_id)
  REFERENCES chatbot_assistant_revisions(org_id,assistant_id,id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE chatbot_skills (
  id text PRIMARY KEY, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1, enabled boolean NOT NULL DEFAULT true, UNIQUE(org_id,id)
);
CREATE TABLE chatbot_skill_revisions (
  id text PRIMARY KEY, org_id text NOT NULL, skill_id text NOT NULL, revision integer NOT NULL,
  name text NOT NULL, description text NOT NULL, instructions text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(org_id,id), UNIQUE(skill_id,revision),
  FOREIGN KEY(org_id,skill_id) REFERENCES chatbot_skills(org_id,id) ON DELETE CASCADE
);
CREATE TABLE chatbot_documents (
  id text PRIMARY KEY, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title text NOT NULL, assistant_id text, account_id text REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  thread_id text REFERENCES conversations(id) ON DELETE CASCADE, created_by text NOT NULL,
  UNIQUE(org_id,id), CHECK(thread_id IS NULL OR account_id IS NOT NULL),
  FOREIGN KEY(org_id,assistant_id) REFERENCES chatbot_assistants(org_id,id) ON DELETE CASCADE
);
CREATE TABLE chatbot_document_versions (
  id text PRIMARY KEY, org_id text NOT NULL, document_id text NOT NULL, revision integer NOT NULL,
  filename text NOT NULL, mime text NOT NULL, content_hash text NOT NULL, original bytea NOT NULL,
  state text NOT NULL DEFAULT 'processing' CHECK(state IN ('processing','ready','error','published','revoked')),
  error text, previewed_by text, published_by text, created_at timestamptz NOT NULL DEFAULT now(),
  effective_from timestamptz, effective_until timestamptz, CHECK(octet_length(original)<=5242880),
  UNIQUE(org_id,id), UNIQUE(document_id,revision),
  FOREIGN KEY(org_id,document_id) REFERENCES chatbot_documents(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_doc_effective ON chatbot_document_versions(org_id,document_id,revision DESC) WHERE state='published';
CREATE TABLE chatbot_document_chunks (
  id text PRIMARY KEY, org_id text NOT NULL, version_id text NOT NULL, position integer NOT NULL,
  locator jsonb NOT NULL, text text NOT NULL, words text[] NOT NULL, heading_words text[] NOT NULL,
  UNIQUE(version_id,position), FOREIGN KEY(org_id,version_id) REFERENCES chatbot_document_versions(org_id,id) ON DELETE CASCADE
);
CREATE INDEX chatbot_chunk_words ON chatbot_document_chunks USING gin(words);
CREATE TABLE chatbot_lessons (
  id text PRIMARY KEY, org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1, kind text NOT NULL CHECK(kind IN ('fact','method','policy')),
  text text NOT NULL, state text NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','published','revoked')),
  assistant_id text, account_id text REFERENCES zalo_accounts(id) ON DELETE CASCADE,
  thread_id text REFERENCES conversations(id) ON DELETE CASCADE, run_id text, draft_id text,
  edited_by text NOT NULL, approved_by text, document_id text,
  UNIQUE(org_id,id), CHECK(draft_id IS NULL OR run_id IS NOT NULL), CHECK(thread_id IS NULL OR account_id IS NOT NULL),
  FOREIGN KEY(org_id,assistant_id) REFERENCES chatbot_assistants(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,document_id) REFERENCES chatbot_documents(org_id,id) ON DELETE CASCADE
);
CREATE TABLE chatbot_lesson_revisions (
  id text PRIMARY KEY, org_id text NOT NULL, lesson_id text NOT NULL, revision integer NOT NULL,
  payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(lesson_id,revision), FOREIGN KEY(org_id,lesson_id) REFERENCES chatbot_lessons(org_id,id) ON DELETE CASCADE
);
