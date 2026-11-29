import { createHash, timingSafeEqual } from "node:crypto"
import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import { env } from "@/env"
import { authorize } from "@/features/agentos/lib/access"
import {
  getPilotAgent,
  pilotModel,
  requireWorkspaceOpenAIKey,
} from "@/features/agentos/lib/model"

export const runtime = "nodejs"

const modelRequest = z.strictObject({
  workspace_id: zodBigintIdAsString(),
  conversation_id: zodBigintIdAsString(),
  contact_inbox_id: zodBigintIdAsString(),
  agent_id: zodBigintIdAsString(),
  user_id: z.string().min(1).max(128),
  model_id: z.string().min(1).max(128),
})

const headers = { "Cache-Control": "no-store" }

function digest(value: string) {
  return createHash("sha256").update(value).digest()
}

export async function POST(request: Request) {
  const internalHost = "builder:3000"
  const forwardedHost = request.headers.get("x-forwarded-host")
  // Next sets x-forwarded-host from Host for a direct request. An ingress
  // host or forwarding chain cannot identify a direct Compose caller.
  if (
    request.headers.get("host") !== internalHost ||
    (forwardedHost !== null && forwardedHost !== internalHost) ||
    request.headers.has("forwarded")
  ) {
    return new Response(null, { status: 404, headers })
  }
  const secret = env.AGENTOS_INTERNAL_SECRET
  const authorization = request.headers.get("authorization")
  if (
    !(
      secret &&
      authorization &&
      timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))
    )
  ) {
    return new Response(null, { status: 401, headers })
  }
  const input = modelRequest.safeParse(await request.json().catch(() => null))
  if (!input.success) {
    return new Response(null, { status: 400, headers })
  }
  const data = input.data
  try {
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
    const key = await requireWorkspaceOpenAIKey(data.workspace_id)
    return Response.json({ api_key: key }, { headers })
  } catch {
    return new Response(null, { status: 404, headers })
  }
}
