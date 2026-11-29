import { authorizeInternalAgentOS } from "@/features/agentos/lib/internal-auth"
import {
  issueJavisMcpToken,
  javisMcpReadGrant,
} from "@/features/agentos/lib/javis-mcp-token"
import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "@/features/agentos/lib/workspace-access"

export const runtime = "nodejs"

const headers = { "Cache-Control": "no-store" }

export async function POST(request: Request) {
  const denied = authorizeInternalAgentOS(request)
  if (denied) {
    return new Response(null, { status: denied, headers })
  }
  const grant = javisMcpReadGrant.safeParse(
    await request.json().catch(() => null),
  )
  if (!grant.success) {
    return new Response(null, { status: 400, headers })
  }
  const { workspace_id, user_id, agent_id } = grant.data
  try {
    await authorizeWorkspaceAssistant(workspace_id, user_id)
    const agent = await resolveWorkspaceAgent(workspace_id, agent_id)
    if (agent.id === agent_id && agent.mcpGroups.length > 0) {
      return Response.json(await issueJavisMcpToken(grant.data), { headers })
    }
  } catch {
    return new Response(null, { status: 404, headers })
  }
  return new Response(null, { status: 404, headers })
}
