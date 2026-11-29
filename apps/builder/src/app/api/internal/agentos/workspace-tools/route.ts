import { withAuditContext } from "@chatbotx.io/business/audit"
import { ChatbotXException } from "@chatbotx.io/business/errors"
import { authorizeInternalAgentOS } from "@/features/agentos/lib/internal-auth"
import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "@/features/agentos/lib/workspace-access"
import {
  readWorkspaceContactMessages,
  workspaceToolRequest,
} from "@/features/agentos/lib/workspace-tools"
import { logger } from "@/lib/log"

export const runtime = "nodejs"

const headers = { "Cache-Control": "no-store" }

export async function POST(request: Request) {
  const denial = authorizeInternalAgentOS(request)
  if (denial) {
    return new Response(null, { status: denial, headers })
  }
  const payload = workspaceToolRequest.safeParse(
    await request.json().catch(() => null),
  )
  if (!payload.success) {
    return new Response(null, { status: 400, headers })
  }
  const {
    workspace_id: workspaceId,
    user_id: userId,
    agent_id,
    run_id,
  } = payload.data
  try {
    await authorizeWorkspaceAssistant(workspaceId, userId)
    const agent = await resolveWorkspaceAgent(workspaceId, agent_id)
    if (agent.id !== agent_id) {
      return new Response(null, { status: 404, headers })
    }
  } catch {
    return new Response(null, { status: 404, headers })
  }
  try {
    const result = await withAuditContext(
      { workspaceId, userId, source: `javis:${run_id}` },
      () => readWorkspaceContactMessages(workspaceId, payload.data.arguments),
    )
    return Response.json({ result }, { headers })
  } catch (error) {
    if (error instanceof ChatbotXException) {
      // Return a machine-readable domain code. Error messages can contain
      // user-provided data, so they are not copied across the runtime boundary.
      return Response.json(
        { error: error.code },
        { status: error.httpStatusCode ?? 400, headers },
      )
    }
    logger.error(
      { err: error, runId: run_id },
      "Workspace assistant tool failed",
    )
    return new Response(null, { status: 500, headers })
  }
}
