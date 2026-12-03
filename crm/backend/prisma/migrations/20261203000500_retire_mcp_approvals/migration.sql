BEGIN;

SET LOCAL app.bypass_rls = 'on';

UPDATE "mcp_workspace_approvals"
SET "status" = CASE WHEN "effect_started_at" IS NULL THEN 'expired' ELSE 'unknown' END,
    "reason" = 'approval_retired',
    "payload" = NULL,
    "preview" = NULL,
    "provenance" = '{}'::jsonb,
    "expires_at" = CURRENT_TIMESTAMP,
    "updated_at" = CURRENT_TIMESTAMP
WHERE "status" IN ('approval_required', 'dispatching');

COMMIT;
