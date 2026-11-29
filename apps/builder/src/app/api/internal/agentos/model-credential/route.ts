import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import { authorize } from "@/features/agentos/lib/access"
import { authorizeInternalAgentOS } from "@/features/agentos/lib/internal-auth"
import {
  getPilotAgent,
  pilotModel,
  requireWorkspaceOpenAIKey,
} from "@/features/agentos/lib/model"

import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "@/features/agentos/lib/workspace-access"

export const runtime = "nodejs"

const scope = z.strictObject({
  workspace_id: zodBigintIdAsString(),
  agent_id: zodBigintIdAsString(),
  user_id: z.string().min(1).max(128),
  model_id: z.string().min(1).max(128),
})

const headers = { "Cache-Control": "no-store" }

const modelRequest = z.union([
  scope.extend({
    conversation_id: zodBigintIdAsString(),
    contact_inbox_id: zodBigintIdAsString(),
  }),
  scope.extend({ purpose: z.literal("workspace") }),
])

export async function POST(request: Request) {
  const denied = authorizeInternalAgentOS(request)
  if (denied) {
    return new Response(null, { status: denied, headers })
  }
  const input = modelRequest.safeParse(await request.json().catch(() => null))
  if (!input.success) {
    return new Response(null, { status: 400, headers })
  }
  const data = input.data
  try {
    if ("purpose" in data) {
      await authorizeWorkspaceAssistant(data.workspace_id, data.user_id)
      const agent = await resolveWorkspaceAgent(
        data.workspace_id,
        data.agent_id,
      )
      if (agent.id !== data.agent_id || agent.modelId !== data.model_id) {
        return new Response(null, { status: 404, headers })
      }
    } else {
      await authorize(
        {
          workspaceId: data.workspace_id,
          conversationId: data.conversation_id,
          contactInboxId: data.contact_inbox_id,
          agentId: data.agent_id,
        },
        { userId: data.user_id, isSupportSession: false },
        true,
      )
      const agent = await getPilotAgent(data.workspace_id, data.agent_id)
      if (pilotModel(agent.models) !== data.model_id) {
        return new Response(null, { status: 404, headers })
      }
    }
    const key = await requireWorkspaceOpenAIKey(data.workspace_id)
    return Response.json({ api_key: key }, { headers })
  } catch {
    return new Response(null, { status: 404, headers })
  }
}
