#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Deep suites start their own test services. Keep incidental Prisma access off real databases.
export DATABASE_URL=postgresql://test:test@localhost:5432/test
export MIGRATION_DATABASE_URL="$DATABASE_URL"
export MCP_OAUTH_E2E=1

pg_bin="$(pg_config --bindir)"
export PATH="$pg_bin:$PATH"

(cd backend && npm exec --offline -- prisma generate)
npm --prefix backend test -- tests/feature-defaults.test.ts tests/mcp-auth.test.ts tests/mcp-oauth-provider.test.ts
npm --prefix backend test -- tests/group-roster-sync.test.ts tests/group-routes.test.ts tests/group-scan-worker.test.ts tests/group-scan-routes.test.ts tests/group-message-mentions.test.ts tests/friend-routes.test.ts tests/friend-routes-all-nicks.test.ts tests/mcp-attachments.test.ts
GROUP_ROSTER_DB_TEST=1 npm --prefix backend test -- tests/group-roster-db.test.ts
npm --prefix backend test -- tests/custom-report-sqli.test.ts tests/report-access.test.ts tests/unit/internal-ai-routes.test.ts tests/unit/internal-ai-provider-http.test.ts
CHATBOT_DB_TEST=1 npm --prefix backend test -- tests/mcp-zalo-health.test.ts tests/report-postgres.test.ts
CHATBOT_DB_TEST=1 npm --prefix backend test -- tests/mcp-parity-policy.test.ts tests/mcp-organization.test.ts tests/mcp-organization-rbac.test.ts tests/mcp-crm-management-routes.test.ts tests/mcp-crm-management-postgres.test.ts tests/mcp-zalo-operations.test.ts tests/mcp-list-entry-lookup.test.ts tests/mcp-group-scan-recovery.test.ts
CHATBOT_DB_TEST=1 npm --prefix backend test -- tests/customer-card-rules.test.ts tests/customer-card-profiles-postgres.test.ts tests/customer-card-migration-postgres.test.ts tests/mcp-customer-profiles.test.ts
CHATBOT_DB_TEST=1 npm --prefix backend test -- tests/zalo-history-repository.test.ts
CHATBOT_REDIS_TEST=1 npm --prefix backend test -- tests/zalo-sync-operations.test.ts tests/zalo-ghost-fix.test.ts tests/manual-disconnect-needs-qr.test.ts
CHATBOT_DB_TEST=1 CHATBOT_REDIS_TEST=1 MCP_OAUTH_E2E=1 npm --prefix backend test -- tests/mcp-workspace- --maxWorkers=3
npm --prefix backend test -- tests/chat-routes.test.ts tests/chat-operations-routes.test.ts tests/direct-conversation-routes.test.ts tests/mcp-write-permissions.test.ts tests/zinstant-proxy-auth.test.ts tests/unit/tag-dual-write.test.ts tests/unit/tag-service-merge.test.ts
bash scripts/test-authorization.sh
CHATBOT_DB_TEST=1 CHATBOT_REDIS_TEST=1 npm --prefix backend test -- tests/chatbot- --maxWorkers=3
npm --prefix backend run build
(cd frontend && npm exec --offline -- playwright install chromium)
npm --prefix frontend run test:e2e:chatbot
(cd backend && npm exec --offline -- tsx ../frontend/e2e/developer-api-key-journey.ts)
(cd backend && npm exec --offline -- tsx ../frontend/e2e/mcp-workspace-journey.ts)
(cd backend && npm exec --offline -- tsx ../frontend/e2e/customer-profiles-journey.ts)
(cd backend && npm exec --offline -- tsx ../frontend/e2e/zalo-history-journey.ts)
npm --prefix frontend test
npm --prefix mcp test
npm --prefix mcp run check
shellcheck scripts/deployment/*.sh
