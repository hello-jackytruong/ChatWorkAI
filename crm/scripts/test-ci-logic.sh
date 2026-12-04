#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Selected suites use mocks or pure logic. Prisma imports use a fixture URL.
export DATABASE_URL=postgresql://test:test@localhost:5432/test

npm --prefix backend test -- \
  tests/feature-defaults.test.ts \
  tests/mcp-auth.test.ts \
  tests/mcp-write-permissions.test.ts \
  tests/mcp-parity-policy.test.ts \
  tests/chat-routes.test.ts \
  tests/chat-operations-routes.test.ts \
  tests/chatbot-policy.test.ts \
  tests/chatbot-profile-identifiers.test.ts \
  tests/chatbot-turn-budget.test.ts \
  tests/customer-card-rules.test.ts \
  tests/group-message-mentions.test.ts \
  tests/report-access.test.ts \
  tests/security/socket-auth.test.ts \
  tests/security/tenant-context.test.ts \
  tests/security/tenant-guard.test.ts \
  tests/zalo-history-pages.test.ts \
  tests/zalo-history-media.test.ts \
  tests/zalo-history-media-access.test.ts \
  tests/zalo-phone-transfer.test.ts \
  tests/zalo-phone-backup.test.ts \
  tests/zalo-phone-import.test.ts \
  tests/zalo-phone-staging.test.ts \
  tests/zalo-ghost-fix.test.ts

npm --prefix frontend test -- --exclude '**/*.dom.spec.ts'
npm --prefix mcp test
npm --prefix mcp run check
(cd backend && npm exec --offline -- tsc --noEmit)
(cd frontend && npm exec --offline -- vue-tsc -b)
