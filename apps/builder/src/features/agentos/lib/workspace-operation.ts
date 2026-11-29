import { aiAgentService } from "@chatbotx.io/business"
import { ORPCError } from "@orpc/server"
import { env } from "@/env"
import {
  type WorkspaceAssistantInput,
  workspaceAssistantView,
} from "../workspace-schema"
import type { Actor } from "./access"
import { requireWorkspaceOpenAIKey } from "./model"
import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "./workspace-access"

export async function runWorkspaceAssistant(
  input: WorkspaceAssistantInput,
  actor: Actor,
) {
  if (
    actor.isSupportSession ||
    !env.AGENTOS_URL ||
    !env.AGENTOS_INTERNAL_SECRET
  ) {
    throw new ORPCError("NOT_FOUND")
  }
  const { action, workspaceId } = input
  const member = await authorizeWorkspaceAssistant(workspaceId, actor.userId)
  const agent =
    action === "chat"
      ? await resolveWorkspaceAgent(workspaceId, input.agentId)
      : null
  if (agent) {
    await requireWorkspaceOpenAIKey(workspaceId)
  }

  const response = await fetch(
    new URL(`/workspace/${action}`, env.AGENTOS_URL),
    {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${env.AGENTOS_INTERNAL_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        user_id: actor.userId,
        ...(action !== "list" && { thread_id: input.threadId }),
        ...(action === "chat" &&
          agent && {
            agent_id: agent.id,
            agent_name: agent.name,
            request_id: input.requestId,
            message: input.message,
            model_id: agent.modelId,
            agent_prompt: agent.prompt ?? "",
            introduction: agent.introduction ?? "",
            workspace_timezone: member.workspace.timezone,
          }),
      }),
      signal: AbortSignal.timeout(15_000),
    },
  ).catch(() => {
    throw new ORPCError("BAD_GATEWAY")
  })
  if (!response.ok) {
    if (response.status === 409) {
      throw new ORPCError("CONFLICT")
    }
    if (response.status === 404) {
      throw new ORPCError("NOT_FOUND")
    }
    throw new ORPCError("BAD_GATEWAY")
  }
  const result = workspaceAssistantView.safeParse(
    await response.json().catch(() => null),
  )
  if (!result.success) {
    throw new ORPCError("BAD_GATEWAY")
  }
  if (action === "list") {
    const [agents, preferred, fallback] = await Promise.all([
      aiAgentService.listJavisAgents(workspaceId),
      aiAgentService.findJavisDefaultId(workspaceId),
      aiAgentService.findDefault(workspaceId),
    ])
    const compatible = agents.filter((entry) => entry.javisModel)
    return {
      ...result.data,
      agents: compatible,
      defaultAgentId:
        compatible.find((entry) => entry.id === preferred)?.id ??
        compatible.find((entry) => entry.id === fallback?.id)?.id ??
        compatible[0]?.id ??
        null,
    }
  }
  return result.data
}
