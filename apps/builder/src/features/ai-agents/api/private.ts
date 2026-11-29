import { aiAgentService } from "@chatbotx.io/business"
import { ORPCError } from "@orpc/server"
import { withWorkspaceIdSchema } from "@/features/workspaces/schema/resource"
import { workspaceAuthorizedMidddleware } from "@/middlewares/auth"
import { authorizedAPI } from "@/orpc"
import { canManageJavis } from "../lib/javis-admin-access"
import { listAIAgents } from "../queries"
import { listAIAgentsRequest, listAIAgentsResponse } from "../schema/query"
import { agentRoutingInput, agentRoutingView } from "../schema/routing"

const listAIAgentsAPI = authorizedAPI
  .route({
    method: "GET",
    path: "/workspaces/{workspaceId}/ai-agents",
    summary: "List AI agents",
    tags: ["AI"],
  })
  .input(listAIAgentsRequest.and(withWorkspaceIdSchema))
  .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
  .output(listAIAgentsResponse)
  .handler(async ({ input }) => await listAIAgents(input))

export const aiAgentsAuthenticatedAPI = {
  listAIAgentsAPI,
  routing: authorizedAPI
    .route({
      method: "GET",
      path: "/workspaces/{workspaceId}/ai-agents/routing",
    })
    .input(withWorkspaceIdSchema)
    .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
    .output(agentRoutingView)
    .handler(({ context, input }) => {
      if (!canManageJavis(context)) {
        throw new ORPCError("FORBIDDEN")
      }
      return aiAgentService.getRouting(input.workspaceId)
    }),
  updateRouting: authorizedAPI
    .route({
      method: "PATCH",
      path: "/workspaces/{workspaceId}/ai-agents/routing",
    })
    .input(withWorkspaceIdSchema.and(agentRoutingInput))
    .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
    .output(agentRoutingView)
    .handler(({ context, input }) => {
      if (!canManageJavis(context)) {
        throw new ORPCError("FORBIDDEN")
      }
      return aiAgentService.setRouting(input.workspaceId, input)
    }),
}
