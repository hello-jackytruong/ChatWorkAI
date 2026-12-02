import type { RouteLocationNormalized, RouteLocationRaw } from 'vue-router';

export const mcpSettingsPath = '/settings/dev/mcp';
const approvalIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readMcpApprovalId(value: unknown) {
  return typeof value === 'string' && approvalIdPattern.test(value) ? value : undefined;
}

export function mcpApprovalLocation(approvalId: string): RouteLocationRaw {
  return { path: mcpSettingsPath, query: { tab: 'approvals', approvalId } };
}

export function mcpApprovalLoginLocation(route: Pick<RouteLocationNormalized, 'path' | 'query'>): RouteLocationRaw {
  const approvalId = route.path === mcpSettingsPath && route.query.tab === 'approvals'
    ? readMcpApprovalId(route.query.approvalId) : undefined;
  return approvalId ? { path: '/login', query: { mcpApprovalId: approvalId } } : '/login';
}
