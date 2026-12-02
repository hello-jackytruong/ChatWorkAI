ALTER TABLE "mcp_access_tokens"
  ADD COLUMN "operation_grants" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "issuer_scope_hash" TEXT,
  ADD CONSTRAINT "mcp_access_tokens_operation_grants_exclusive"
    CHECK (cardinality("operation_grants") = 0 OR cardinality("operations") = 0);
