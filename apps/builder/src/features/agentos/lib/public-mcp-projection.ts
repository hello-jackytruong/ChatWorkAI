import { workspaceApiTokenScopes } from "@chatbotx.io/database/partials"
import {
  type OpenAPISpec,
  parseOperation,
} from "@chatbotx.io/utils/mcp-openapi"
import { isReadOnlyTokenAllowedMethod } from "@/lib/workspace/read-only-token-method"
import type { WorkspaceMcpCatalogEntry } from "./mcp-catalog"

// Resource families with their own authentication, executable configuration, or
// delivery contracts. Ordinary workspace resources inherit the public MCP schema.
const privateFamilies = new Set([
  "aiAgents",
  "aiFunctions",
  "aiMcpServers",
  "botSimulator",
  "connectSessions",
  "connections",
  "contactSyncs",
  "decisionConnections",
  "decisionProfiles",
  "externalWebhooks",
  "inboundWebhooks",
  "paymentProviders",
  "realtime",
  "smtpIntegrations",
  "spreadsheets",
  "token",
  "webhooks",
  "me",
  "flows",
  "integrations",
  "templateInstallations",
  "templatePreviews",
  "templateStore",
  "webshop",
  "channels",
  "workspaceMembers",
  "facebookMarketingMessages",
])
const restrictedOperations: Record<string, string[]> = {
  contacts: [
    "getExportFile",
    "sendMessage",
    "sendFlow",
    "triggerAutoReply",
    "subscribeSequences",
    "setSequences",
    "bulkSubscribeSequences",
  ],
  messages: [
    "create",
    "sendWhatsappTemplate",
    "requestWhatsappCallPermission",
    "resend",
  ],
  pipelines: ["setMember", "removeMember"],
  broadcasts: [
    "schedule",
    "resume",
    "resend",
    "create",
    "update",
    "updateDraft",
  ],
  miniApps: [
    "get",
    "create",
    "update",
    "getFlowJson",
    "publishWhatsapp",
    "pushWhatsappDraft",
    "publishWhatsappDraft",
    "getWhatsappPreview",
  ],
  templates: [
    "create",
    "get",
    "update",
    "getLink",
    "updateShare",
    "rotateShare",
    "uninstallInstaller",
    "restoreBackup",
  ],
  commentAutomations: ["processMissedComments"],
  ads: [
    "createCampaign",
    "publishCampaign",
    "retryCampaign",
    "startRetargetAudienceSync",
  ],
  zaloAccounts: [
    "sendDirectMessage",
    "sendGroupMessage",
    "getProxy",
    "updateProxy",
    "authorizeMediaDownload",
  ],
}
const privilegedOperation =
  /(?:token|secret|password|authorization|apiKey|credential|webhook|connectLink|bookingLink|paymentLink|uploadUrl|rewards|setMembers|accessLink|viewLink|shareLink|testEvent)/i
function isDelegable(operationId: string, declaration?: "allow" | "deny") {
  const [family, ...segments] = operationId.split(".")
  const action = segments.join(".")
  if (!action) {
    return false
  }
  if (declaration === "deny") {
    return false
  }
  if (family === "zaloAccounts") {
    return [
      "listGroups",
      "listGroupMembers",
      "listNativeLabels",
      "getHistorySyncStatus",
      "getConversationHistorySyncStatus",
      "listStickers",
      "getMessageCapabilities",
      "getStatus",
      "getGroupManagementCapability",
      "getContactPresence",
      "getMessageOperation",
    ].includes(action)
  }
  if (family === "integrations") {
    return action === "list"
  }
  if (family === "flows") {
    return ["list", "listNodes"].includes(action)
  }
  if (
    family.endsWith("Channels") ||
    family === "shopify" ||
    family === "woocommerce"
  ) {
    return (
      (declaration === "allow" && !privilegedOperation.test(operationId)) ||
      [
        "list",
        "getStatus",
        "getCoexistStatus",
        "getSettings",
        "getCommentToMessage",
      ].includes(action)
    )
  }
  return !(
    privateFamilies.has(family) ||
    privilegedOperation.test(operationId) ||
    restrictedOperations[family]?.includes(action)
  )
}
// API contracts can opt out directly. Also reject credential fields in nested
// request/response schemas, including shared components referenced by $ref.
const secretField =
  /^(?:accessToken|refreshToken|apiKey|clientSecret|password|privateKey|secretText|bearerToken|signingSecret|signedUrl|presignedUrl|uploadUrl|downloadUrl|downloadToken|proxyPassword)$/i
function exposesCredential(
  schema: unknown,
  components: Record<string, unknown>,
  visited: Set<object>,
): boolean {
  if (!schema || typeof schema !== "object" || visited.has(schema)) {
    return false
  }
  visited.add(schema)
  const fields = schema as Record<string, unknown>
  if (
    typeof fields.$ref === "string" &&
    fields.$ref.startsWith("#/components/schemas/") &&
    exposesCredential(
      components[fields.$ref.slice("#/components/schemas/".length)],
      components,
      visited,
    )
  ) {
    return true
  }
  if (
    fields.properties &&
    typeof fields.properties === "object" &&
    Object.keys(fields.properties).some((key) => secretField.test(key))
  ) {
    return true
  }
  return Object.values(fields).some((value) =>
    exposesCredential(value, components, visited),
  )
}

export function projectWorkspaceMcpCatalog(document: unknown) {
  const { paths = {}, components } = document as OpenAPISpec
  const rows: WorkspaceMcpCatalogEntry[] = []
  const frequency = new Map<string, number>()
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      const id = operation.operationId
      if (!id) {
        continue
      }
      const route = parseOperation(path, method, operation, "")
      if (!route) {
        continue
      }
      frequency.set(route.name, (frequency.get(route.name) ?? 0) + 1)
      if (
        !(
          path.startsWith("/v1/") &&
          isDelegable(id, operation["x-mcp"]?.workspaceDelegation) &&
          route.scope
        ) ||
        route.annotations.openWorldHint ||
        route.hitlPolicy === "confirm_outbound" ||
        (route.hitlPolicy === "none" && !route.annotations.readOnlyHint) ||
        operation.responses?.["202"] ||
        exposesCredential(operation, components?.schemas ?? {}, new Set())
      ) {
        continue
      }
      // AgentOS exchanges JSON tool arguments and JSON results with MCP.
      const requestTypes = operation.requestBody?.content
      if (requestTypes && !requestTypes["application/json"]) {
        continue
      }
      const isRead =
        route.annotations.readOnlyHint && route.hitlPolicy === "none"
      if (
        isRead &&
        !isReadOnlyTokenAllowedMethod(
          route.method as Parameters<typeof isReadOnlyTokenAllowedMethod>[0],
          path,
        )
      ) {
        continue
      }
      const parsed = workspaceApiTokenScopes
        .array()
        .nonempty()
        .safeParse([route.scope].flat())
      if (!parsed.success) {
        continue
      }
      const scopes = parsed.data
      const fields = Object.keys(route.inputSchema.properties)
        .filter((key) => key !== "_confirm")
        .sort()
      const required = [...(route.inputSchema.required ?? [])].sort()
      rows.push({
        method: route.method,
        path,
        operationId: id,
        tool: route.name,
        access: isRead ? ("read" as const) : ("manage" as const),
        scopes,
        fields,
        required,
      })
    }
  }
  // Ambiguous tool names cannot bind a delegated write to one public procedure.
  return rows.filter((row) => frequency.get(row.tool) === 1)
}
