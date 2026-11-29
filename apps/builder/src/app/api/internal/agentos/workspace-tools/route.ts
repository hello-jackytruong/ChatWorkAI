import { withAuditContext } from "@chatbotx.io/business/audit"
import { ChatbotXException } from "@chatbotx.io/business/errors"
import { authorizeInternalAgentOS } from "@/features/agentos/lib/internal-auth"
import { allowsJavisMcpTool } from "@/features/agentos/lib/mcp-tool-access"
import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "@/features/agentos/lib/workspace-access"
import {
  prepareTagContact,
  readWorkspaceContactMessages,
  workspaceToolRequest,
} from "@/features/agentos/lib/workspace-tools"
import { logger } from "@/lib/log"
import { assertConversationAccessForCaller } from "@/lib/public-api/member-scope"

export const runtime = "nodejs"

const fields = new Set(["contact_id", "from", "to", "limit", "cursor"])
const headers = { "Cache-Control": "no-store" }

export async function POST(request: Request) {
  const denial = authorizeInternalAgentOS(request)
  if (denial) {
    return new Response(null, { status: denial, headers })
  }
  const raw = await request.json().catch(() => null)
  if (raw?.tool === "execute_write") {
    const { executeAuthorizedWriteCallback } = await import(
      "@/features/agentos/lib/workspace-mcp-approval"
    )
    return executeAuthorizedWriteCallback(raw)
  }
  if (
    raw?.tool === "prepare_message" ||
    raw?.tool === "inspect_message_delivery"
  ) {
    const { workspaceSendCallback } = await import(
      "@/features/agentos/lib/workspace-send"
    )
    return workspaceSendCallback(raw)
  }
  const payload = workspaceToolRequest.safeParse(raw)
  if (!payload.success) {
    const path = payload.error.issues[0]?.path.at(-1)
    return Response.json(
      {
        code: "invalid_arguments",
        field: typeof path === "string" && fields.has(path) ? path : null,
      },
      { status: 400, headers },
    )
  }
  const {
    workspace_id: workspaceId,
    user_id: userId,
    agent_id,
    run_id,
  } = payload.data
  let member: Awaited<ReturnType<typeof authorizeWorkspaceAssistant>>
  try {
    member = await authorizeWorkspaceAssistant(workspaceId, userId)
    const agent = await resolveWorkspaceAgent(workspaceId, agent_id)
    const operation =
      payload.data.tool === "prepare_tag_contact"
        ? "contacts_add_tags"
        : "contacts_list_messages"
    if (
      agent.id !== agent_id ||
      !allowsJavisMcpTool(agent.mcpGroups, operation)
    ) {
      return new Response(null, { status: 404, headers })
    }
  } catch {
    return new Response(null, { status: 404, headers })
  }
  try {
    const context = { member, workspace: { id: workspaceId } }
    const input = payload.data
    const result = await withAuditContext(
      { workspaceId, userId, source: `javis:${run_id}` },
      async () =>
        input.tool === "prepare_tag_contact"
          ? prepareTagContact(context, input.arguments.contactId)
          : readWorkspaceContactMessages(workspaceId, input.arguments, (id) =>
              assertConversationAccessForCaller(context, id),
            ),
    )
    return Response.json({ result }, { headers })
  } catch (error) {
    if (error instanceof ChatbotXException) {
      // Return a machine-readable domain code. Error messages can contain
      // user-provided data, so they are not copied across the runtime boundary.
      return Response.json(
        {
          code: error.field === "cursor" ? "invalid_cursor" : error.code,
          field: error.field && fields.has(error.field) ? error.field : null,
        },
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
