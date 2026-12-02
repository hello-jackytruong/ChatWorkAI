import type { Action, Resource } from '../rbac/permission-types.js';
import type { McpScope } from './provider.js';

export type Grant = readonly [Resource, Action];
export type NickPermission = 'read' | 'chat' | 'admin';
type NickRestriction = {
  permission: NickPermission;
  segment?: number;
  viaConversation?: true;
  viaFriend?: true;
};
export type PatToolDefinition = {
  name: string;
  scope: McpScope;
  operations: readonly string[];
  grants: readonly Grant[];
  anyGrant?: readonly Grant[];
  nick?: NickRestriction;
  organizationAdmin?: true;
  personalOnly?: boolean;
  webPath?: string;
};
export type PatRollout = 'inbox' | 'assistant' | 'organization' | 'zalo';
export type PatGroup = {
  id: string;
  label: string;
  tools: readonly PatToolDefinition[];
  accountBound?: true;
  rollout?: PatRollout;
  personalOnly?: true;
};

export function patTool(name: string, scope: McpScope, routes: readonly string[], grants: readonly Grant[],
  options?: Pick<PatToolDefinition, 'nick' | 'organizationAdmin' | 'anyGrant' | 'personalOnly'>): PatToolDefinition {
  return { name, scope, grants, ...options, operations: routes.map(route => route.replace(' /', ' /api/v1/')) };
}

export function webOnlyPatTool(name: string, scope: McpScope, routes: readonly string[], webPath: string): PatToolDefinition {
  return { ...patTool(name, scope, routes, []), webPath };
}
