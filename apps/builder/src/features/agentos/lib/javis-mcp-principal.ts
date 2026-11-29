import { userService } from "@chatbotx.io/business"
import { workspaceApiTokenScopes } from "@chatbotx.io/database/partials"
import { ORPCError } from "@orpc/server"
import { recipientLookupInput } from "@/features/contacts/schema/recipient-lookup"
import { fingerprintInput } from "@/lib/idempotency/api-idempotency"
import { toSessionUser } from "@/lib/mobile-auth/resolve-mobile-principal"
import { verifyJavisMcpToken } from "./javis-mcp-token"
import {
  allowedMcpOperations,
  ensurePublicCatalog,
  isCatalogOperation,
  isJavisMcpMutationInputAllowed,
  matchJavisMcpRoute,
} from "./mcp-catalog"
import { allowsJavisMcpTool } from "./mcp-tool-access"
import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "./workspace-access"

export async function resolveJavisMcpPrincipal(props: {
  token: string
  requestedWorkspaceId?: string
  method?: string
  path?: string
  input: unknown
}) {
  const grant = await verifyJavisMcpToken(props.token)
  if (!grant) {
    throw new ORPCError("INVALID_CHATBOT_TOKEN", { status: 401 })
  }
  if (props.requestedWorkspaceId !== grant.workspace_id) {
    throw new ORPCError("FORBIDDEN", {
      message: "Workspace does not match the delegated request",
    })
  }
  let route = matchJavisMcpRoute(props.method, props.path)
  if (!route) {
    await ensurePublicCatalog()
    route = matchJavisMcpRoute(props.method, props.path)
  }
  if (
    !route ||
    (route.access === "manage" &&
      (grant.access !== "manage" ||
        grant.mutation.operationId !== route.operationId ||
        !isJavisMcpMutationInputAllowed(route.tool, props.input) ||
        grant.mutation.inputHash !== (await fingerprintInput(props.input))))
  ) {
    throw new ORPCError("FORBIDDEN", {
      message: "Operation is outside the delegated request",
    })
  }
  const workspaceId = grant.workspace_id
  const userId = grant.user_id
  const { workspace, ...member } = await authorizeWorkspaceAssistant(
    workspaceId,
    userId,
  )
  const agent = await resolveWorkspaceAgent(workspaceId, grant.agent_id)
  const user = await userService.findById(userId)
  if (
    agent.id !== grant.agent_id ||
    !allowsJavisMcpTool(agent.mcpGroups, route.tool) ||
    (route.tool === "contacts_list" &&
      !agent.mcpGroups.includes("read") &&
      !agent.mcpGroups.includes("api_contacts") &&
      !recipientLookupInput.safeParse(props.input).success) ||
    !user ||
    user.deletionRequestedAt ||
    user.mustChangePassword
  ) {
    throw new ORPCError("FORBIDDEN")
  }

  // Introspection advertises only routes available to this agent. Each concrete
  // procedure receives its own scopes, including explicit grants for secondary checks.
  const configuredScopes = workspaceApiTokenScopes.options.filter((scope) =>
    agent.mcpGroups.some((group) => group === `api_${scope}`),
  )
  let legacyScopes = isCatalogOperation(route.tool) ? [] : route.scopes
  if (route.tool === "token_get") {
    if (configuredScopes.length) {
      await ensurePublicCatalog()
    }
    legacyScopes = allowedMcpOperations
      .filter(
        (operation) =>
          !isCatalogOperation(operation.tool) &&
          allowsJavisMcpTool(agent.mcpGroups, operation.tool),
      )
      .flatMap((operation) => operation.scopes)
  }
  return {
    member,
    workspace,
    user: toSessionUser(user),
    audit: { userId, source: `javis:${grant.run_id}` },
    apiToken: {
      id: `javis:${workspaceId}:${userId}`,
      workspaceId,
      permission:
        grant.access === "manage" && route.access === "manage"
          ? ("full" as const)
          : ("read_only" as const),
      scopes: [...new Set([...configuredScopes, ...legacyScopes])],
      isDefault: false,
    },
    approvedRecipientVersion:
      grant.access === "manage" && route.operationId === "messages.create"
        ? grant.mutation.recipientVersion
        : undefined,
    approvalId:
      grant.access === "manage" && route.access === "manage"
        ? grant.mutation.approvalId
        : null,
  }
}
