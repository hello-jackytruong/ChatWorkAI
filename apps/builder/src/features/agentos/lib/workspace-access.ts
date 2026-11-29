import {
  aiAgentService,
  isWorkspaceScheduledForDeletion,
  workspaceMemberService,
} from "@chatbotx.io/business"
import { isWorkspaceAdminMember } from "@chatbotx.io/business/workspace-member/predicates"
import { resolveJavisMcpGroups } from "@chatbotx.io/database/partials"
import { ORPCError } from "@orpc/server"
import { javisOpenAIModel } from "@/features/ai-agents/lib/javis-model"
import { assertWorkspaceNotBlocked } from "@/lib/workspace-quota"
import { isPilotWorkspace } from "./config"

export async function authorizeWorkspaceAssistant(
  workspaceId: string,
  userId: string,
) {
  if (!isPilotWorkspace(workspaceId)) {
    throw new ORPCError("NOT_FOUND")
  }
  const member = await workspaceMemberService.findMembership({
    workspaceId,
    userId,
  })
  if (
    !(member && isWorkspaceAdminMember(member)) ||
    isWorkspaceScheduledForDeletion(member.workspace)
  ) {
    throw new ORPCError("NOT_FOUND")
  }
  await assertWorkspaceNotBlocked(member.workspace.ownerId)
  return member
}

function configuredAgent(
  agent: Awaited<ReturnType<typeof aiAgentService.findDefault>>,
) {
  const modelId = agent && javisOpenAIModel(agent.models)
  return agent && modelId
    ? {
        id: agent.id,
        name: agent.name,
        modelId,
        mcpGroups: resolveJavisMcpGroups(agent.javisMcpGroups),
        prompt: agent.prompt,
        introduction: agent.introduction,
      }
    : undefined
}

export async function resolveWorkspaceAgent(
  workspaceId: string,
  agentId?: string,
) {
  if (agentId) {
    const selected = configuredAgent(
      await aiAgentService.findByIdForWorkspace({ workspaceId, id: agentId }),
    )
    if (!selected) {
      throw new ORPCError("PILOT_MODEL_REQUIRED", { status: 422 })
    }
    return selected
  }

  const dedicatedId = await aiAgentService.findJavisDefaultId(workspaceId)
  if (dedicatedId) {
    const dedicated = configuredAgent(
      await aiAgentService.findByIdForWorkspace({
        workspaceId,
        id: dedicatedId,
      }),
    )
    if (dedicated) {
      return dedicated
    }
  }

  const preferred = configuredAgent(
    await aiAgentService.findDefault(workspaceId),
  )
  if (preferred) {
    return preferred
  }
  for (let page = 1; ; page++) {
    const { data, pageCount } = await aiAgentService.listAIAgents({
      workspaceId,
      page,
      perPage: 100,
      sort: [{ id: "id", desc: false }],
    })
    for (const agent of data) {
      const configured = configuredAgent(agent)
      if (configured) {
        return configured
      }
    }
    if (page >= pageCount) {
      throw new ORPCError("PILOT_MODEL_REQUIRED", { status: 422 })
    }
  }
}
