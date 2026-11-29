import { aiAgentService } from "@chatbotx.io/business"
import { notFoundException } from "@chatbotx.io/business/errors"
import { isWorkspaceAdminMember } from "@chatbotx.io/business/workspace-member/predicates"
import { zodBigintAsString } from "@chatbotx.io/utils"
import { ORPCError } from "@orpc/server"
import { z } from "zod"
import { mcpSpec } from "@/lib/orpc/mcp-annotations"
import {
  possibleErrorsOnCreatingResource,
  possibleErrorsOnDeletingResource,
  possibleErrorsOnFindingResource,
  possibleErrorsOnListingResource,
  possibleErrorsOnMutatingResource,
} from "@/lib/orpc/orpc-error-helper"
import { publicListRequest } from "@/lib/public-api/list"
import { workspaceTokenAuthAPIForScope } from "@/orpc"
import {
  createPublicAIAgentRequest,
  updatePublicAIAgentRequest,
} from "../schema/public-action"
import { publicListAIAgentsResponse } from "../schema/query"
import {
  publicAIAgentResourceSchema,
  toPublicAIAgentResource,
} from "../schema/resource"

import { agentRoutingInput, agentRoutingView } from "../schema/routing"

const workspaceTokenAuthAPI = workspaceTokenAuthAPIForScope("automation")

export const aiAgentsPublicRouter = {
  routing: workspaceTokenAuthAPI
    .route({
      method: "GET",
      path: "/v1/ai-agents/routing",
      summary: "Get AI agent assignments",
      description:
        "Returns the workspace and Javis defaults, eligible models, and each connected inbox’s assigned agent.",
      tags: ["AI Agents"],
    })
    .output(agentRoutingView)
    .errors(possibleErrorsOnFindingResource)
    .handler(({ context }) => aiAgentService.getRouting(context.workspace.id)),
  updateRouting: workspaceTokenAuthAPI
    .route({
      method: "PATCH",
      path: "/v1/ai-agents/routing",
      summary: "Update AI agent assignment",
      description:
        "Set the channel fallback (default), the agent for a particular inbox, or the separate workspace default for Javis. Omit agentId or pass null to clear the assignment.",
      tags: ["AI Agents"],
      spec: mcpSpec({ hitlPolicy: "confirm_diff" }),
    })
    .input(agentRoutingInput)
    .output(agentRoutingView)
    .errors(possibleErrorsOnMutatingResource)
    .handler(({ context, input }) =>
      aiAgentService.setRouting(context.workspace.id, input),
    ),
  list: workspaceTokenAuthAPI
    .route({
      method: "GET",
      path: "/v1/ai-agents",
      summary: "List AI agents",
      description:
        "Use this to resolve an AI agent before referencing it in `flows.publish` or changing it with `aiAgents.update`. Returns the configured agents in the workspace. The bot reply delay shown in the agent list is not per agent: it is the workspace setting `smartResponseDelaySeconds`, shared by every agent (read it with `workspaceSettings.get`, change it with `workspaceSettings.update`).",
      tags: ["AI Agents"],
      spec: mcpSpec({ visibility: "default" }),
    })
    .input(publicListRequest)
    .output(publicListAIAgentsResponse)
    .errors(possibleErrorsOnListingResource)
    .handler(async ({ context, input }) => {
      const result = await aiAgentService.listAIAgents({
        workspaceId: context.workspace.id,
        ...input,
        sort: [{ id: "createdAt", desc: true }],
      })
      return { ...result, data: result.data.map(toPublicAIAgentResource) }
    }),

  get: workspaceTokenAuthAPI
    .route({
      method: "GET",
      path: "/v1/ai-agents/{id}",
      summary: "Get AI agent",
      description:
        "Returns one AI agent's configuration. Use `aiAgents.list` to find its id first.",
      tags: ["AI Agents"],
    })
    .input(
      z.object({
        id: zodBigintAsString().describe(
          "AI agent id. Get it from `aiAgents.list`.",
        ),
      }),
    )
    .output(publicAIAgentResourceSchema)
    .errors(possibleErrorsOnFindingResource)
    .handler(async ({ context, input }) => {
      const aiAgent = await aiAgentService.findBy({
        where: { id: input.id, workspaceId: context.workspace.id },
      })
      if (!aiAgent) {
        throw notFoundException("AI agent not found")
      }
      return toPublicAIAgentResource(aiAgent)
    }),

  create: workspaceTokenAuthAPI
    .route({
      method: "POST",
      path: "/v1/ai-agents",
      summary: "Create AI agent",
      description:
        "Adds a configured AI agent to the workspace. Use `aiAgents.list` first to avoid duplicating an existing agent, then use `aiAgents.update` to refine its settings.",
      successStatus: 201,
      tags: ["AI Agents"],
      spec: mcpSpec({ visibility: "default" }),
    })
    .input(createPublicAIAgentRequest)
    .output(publicAIAgentResourceSchema)
    .errors(possibleErrorsOnCreatingResource)
    .handler(async ({ context, input }) => {
      if (
        input.javisMcpGroups !== undefined &&
        !(context.member && isWorkspaceAdminMember(context.member))
      ) {
        throw new ORPCError("FORBIDDEN")
      }
      return toPublicAIAgentResource(
        await aiAgentService.createAndReturn(context.workspace.id, input),
      )
    }),

  update: workspaceTokenAuthAPI
    .route({
      method: "PATCH",
      path: "/v1/ai-agents/{id}",
      summary: "Update AI agent",
      description:
        "Changes settings on an existing AI agent without replacing unrelated fields. Call `aiAgents.list` to resolve its id, and use `aiAgents.get` to inspect the saved result. It does not change the bot reply delay: that is the workspace setting `smartResponseDelaySeconds` (`workspaceSettings.update`).",
      tags: ["AI Agents"],
      spec: mcpSpec({ visibility: "default" }),
    })
    .input(
      updatePublicAIAgentRequest.and(
        z.object({
          id: zodBigintAsString().describe(
            "AI agent id. Get it from `aiAgents.list`.",
          ),
        }),
      ),
    )
    .output(publicAIAgentResourceSchema)
    .errors(possibleErrorsOnMutatingResource)
    .handler(async ({ context, input }) => {
      if (
        input.javisMcpGroups !== undefined &&
        !(context.member && isWorkspaceAdminMember(context.member))
      ) {
        throw new ORPCError("FORBIDDEN")
      }
      const { id, ...data } = input
      return toPublicAIAgentResource(
        await aiAgentService.updateAIAgent(
          { workspaceId: context.workspace.id, id },
          data,
        ),
      )
    }),

  delete: workspaceTokenAuthAPI
    .route({
      method: "DELETE",
      path: "/v1/ai-agents/{id}",
      summary: "Delete AI agent",
      description:
        "Permanently deletes an AI agent. Use `aiAgents.list` to find its id first.",
      successStatus: 204,
      tags: ["AI Agents"],
    })
    .input(
      z.object({
        id: zodBigintAsString().describe(
          "AI agent id. Get it from `aiAgents.list`.",
        ),
      }),
    )
    .errors(possibleErrorsOnDeletingResource)
    .handler(async ({ context, input }) => {
      await aiAgentService.delete({
        workspaceId: context.workspace.id,
        ids: [input.id],
      })
    }),
}
