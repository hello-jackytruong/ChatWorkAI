import type { FastifyInstance } from 'fastify';
import { isMcpApprovalsEnabled, isMcpOAuthEnabled } from '../../config/features.js';
import { loadCurrentPrincipal } from '../auth/current-principal.js';
import { issueCredential, restSecrets, type CredentialActor } from './credential.js';
import { authorizeMcpDispatch } from './workspace-policy.js';
import { guardWorkspaceApproval, type WorkspaceApprovalDependencies } from './workspace-approvals.js';
import { registerWorkspaceApprovalRoutes } from './workspace-approval-routes.js';

export function mountWorkspaceApprovalRuntime(app: FastifyInstance) {
  const dependencies: WorkspaceApprovalDependencies = {
    async authorize(provenance, scope) {
      if (!isMcpApprovalsEnabled() || provenance.scope !== scope) return 'MCP_ACCESS_DENIED';
      if (provenance.source === 'oauth' || provenance.source === 'worker') {
        if (!isMcpOAuthEnabled()) return 'MCP_ACCESS_DENIED';
        // A workflow's short access token is not a durable grant. Recheck its current registration and scope.
        if (provenance.source === 'worker') {
          const registrations: unknown = JSON.parse(process.env.MCP_OAUTH_CLIENTS_JSON ?? '[]');
          if (!Array.isArray(registrations) || !registrations.some(client => client.client_id === provenance.clientId &&
            client.worker?.orgId === provenance.orgId && client.worker?.userId === provenance.actorId &&
            Array.isArray(client.worker.scopes) && client.worker.scopes.includes(scope))) return 'MCP_ACCESS_DENIED';
        }
      }
      return authorizeMcpDispatch(provenance);
    },
    async dispatch({ id, method, url, payload, provenance, scope }) {
      const { orgId, actorId, tv, sid, source, clientId, connectionId, generation, traceId, tool, serviceToken } = provenance;
      if (tv === undefined || !source || !isMcpApprovalsEnabled()) return { statusCode: 403 };
      const identity = await loadCurrentPrincipal({ id: actorId, orgId, tv, sid }, source === 'stdio' || source === 'internal');
      if (!identity) return { statusCode: 401 };
      const actor: CredentialActor = source === 'oauth' ? 'human' : source;
      const signed = issueCredential(restSecrets.key, { ...identity, tv, sid }, { method, url }, actor, clientId ?? source, {
        connectionId, generation, traceId, tool, scope, approvalId: id, serviceToken,
      });
      const headers = source === 'stdio' ? { authorization: 'McpStdio ' + signed } : {
        'x-zalocrm-mcp-credential': signed, 'x-zalocrm-mcp-bridge': restSecrets.peer,
      };
      return app.inject({ method, url, payload, headers });
    },
  };
  app.decorate('workspaceMcpApprovalGuard', (request, reply) => guardWorkspaceApproval(request, reply, dependencies));
  registerWorkspaceApprovalRoutes(app, dependencies);
}
