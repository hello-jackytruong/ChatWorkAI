import type { WorkspaceApiTokenScope } from "@chatbotx.io/database/partials"
import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"

export const tagAttachment = z.strictObject({
  identifier: z.string().regex(/^id:\d{1,18}$/u),
  tagIds: z.tuple([zodBigintIdAsString()]),
})

type McpAccess = "read" | "manage"
type ReadRoute = readonly [
  path: string,
  operationId: string,
  tool: string,
  scope: WorkspaceApiTokenScope,
]
type MutationRoute = {
  method: "POST" | "PUT" | "PATCH"
  path: string
  operationId: string
  scope: WorkspaceApiTokenScope
  fields: readonly string[]
  required?: readonly string[]
}

const readRoutes: readonly ReadRoute[] = [
  ["/v1/token", "token.get", "token_get", "contacts"],
  [
    "/v1/analytics/unique-contact-profiles-count",
    "analytics.uniqueContactProfilesCount",
    "analytics_unique_contact_profiles_count",
    "analytics",
  ],
  [
    "/v1/analytics/inbound-contacts-by-channel",
    "analytics.inboundContactsByChannel",
    "analytics_inbound_contacts_by_channel",
    "analytics",
  ],
  [
    "/v1/analytics/waiting-conversations",
    "analytics.waitingConversations",
    "analytics_waiting_conversations",
    "inbox",
  ],
  [
    "/v1/analytics/filter-options",
    "analytics.filterOptions",
    "analytics_filter_options",
    "analytics",
  ],
  [
    "/v1/analytics/latest-inbound-messages",
    "analytics.latestInboundMessages",
    "analytics_latest_inbound_messages",
    "inbox",
  ],
  [
    "/v1/conversations/{conversationId}/message-history",
    "messages.listEvidence",
    "messages_list_evidence",
    "inbox",
  ],
  ["/v1/contacts", "contacts.list", "contacts_list", "contacts"],
  [
    "/v1/contacts/{identifier}/tags",
    "contacts.listTags",
    "contacts_list_tags",
    "contacts",
  ],
  ["/v1/contacts/{identifier}", "contacts.get", "contacts_get", "contacts"],
  [
    "/v1/contacts/{identifier}/messages",
    "contacts.listMessages",
    "contacts_list_messages",
    "inbox",
  ],
  ["/v1/conversations", "conversations.list", "conversations_list", "inbox"],
  ["/v1/conversations/{id}", "conversations.get", "conversations_get", "inbox"],
  [
    "/v1/conversations/{conversationId}/messages",
    "messages.list",
    "messages_list",
    "inbox",
  ],
  [
    "/v1/conversations/{conversationId}/messages/{messageId}",
    "messages.get",
    "messages_get",
    "inbox",
  ],
  ["/v1/tags", "tags.list", "tags_list", "contacts"],
  ["/v1/tags/{idOrName}", "tags.get", "tags_get", "contacts"],
  ["/v1/working-hours", "workingHours.list", "working_hours_list", "inbox"],
  ["/v1/working-hours/{id}", "workingHours.get", "working_hours_get", "inbox"],
  [
    "/v1/workspace/settings",
    "workspaceSettings.get",
    "workspace_settings_get",
    "settings",
  ],
]

const mutationRoutes = new Map<string, MutationRoute>([
  [
    "messages_create",
    {
      method: "POST",
      path: "/v1/conversations/{conversationId}/messages",
      operationId: "messages.create",
      scope: "inbox",
      fields: ["conversationId", "inboxId", "text", "clientId"],
      required: ["conversationId", "inboxId", "text", "clientId"],
    },
  ],
  [
    "contacts_add_tags",
    {
      method: "POST",
      path: "/v1/contacts/{identifier}/tags",
      operationId: "contacts.addTags",
      scope: "contacts",
      fields: ["identifier", "tagIds"],
      required: ["identifier", "tagIds"],
    },
  ],
  [
    "tags_create",
    {
      method: "POST",
      path: "/v1/tags",
      operationId: "tags.create",
      scope: "contacts",
      fields: ["name", "folderId"],
      required: ["name"],
    },
  ],
  [
    "tags_update",
    {
      method: "PUT",
      path: "/v1/tags/{id}",
      operationId: "tags.update",
      scope: "contacts",
      fields: ["id", "name", "folderId"],
      required: ["id", "name"],
    },
  ],
  [
    "working_hours_create",
    {
      method: "POST",
      path: "/v1/working-hours",
      operationId: "workingHours.create",
      scope: "inbox",
      fields: ["name", "intervals"],
      required: ["name"],
    },
  ],
  [
    "working_hours_update",
    {
      method: "PATCH",
      path: "/v1/working-hours/{id}",
      operationId: "workingHours.update",
      scope: "inbox",
      fields: ["id", "name", "intervals", "dateOverrides"],
      required: ["id"],
    },
  ],
  [
    "workspace_settings_update",
    {
      method: "PATCH",
      path: "/v1/workspace/settings",
      operationId: "workspaceSettings.update",
      scope: "settings",
      fields: [
        "targetCountry",
        "language",
        "timezone",
        "brandColor",
        "smartResponseDelaySeconds",
      ],
    },
  ],
])

type JavisMcpRoute = {
  access: McpAccess
  operationId: string
  scopes: readonly WorkspaceApiTokenScope[]
  tool: string
}

const routes = new Map<string, JavisMcpRoute>([
  ...readRoutes.map<[string, JavisMcpRoute]>(
    ([path, operationId, tool, scope]) => [
      `GET ${path}`,
      { access: "read", operationId, tool, scopes: [scope] },
    ],
  ),
  ...Array.from(
    mutationRoutes,
    ([tool, { method, path, operationId, scope }]): [string, JavisMcpRoute] => [
      `${method} ${path}`,
      { access: "manage", operationId, tool, scopes: [scope] },
    ],
  ),
])

export type WorkspaceMcpCatalogEntry = JavisMcpRoute & {
  method: string
  path: string
  fields: readonly string[]
  required: readonly string[]
}

const publicOperations = new Map<string, WorkspaceMcpCatalogEntry>()
export const allowedMcpOperations = Array.from(routes.values())
const byTool = new Map(allowedMcpOperations.map((route) => [route.tool, route]))
let catalogReady: Promise<void> | undefined

export function ensurePublicCatalog(): Promise<void> {
  catalogReady ??= import("./public-mcp-catalog.server")
    .then(({ loadWorkspaceMcpCatalog }) => loadWorkspaceMcpCatalog())
    .then((entries: readonly WorkspaceMcpCatalogEntry[]) => {
      // Never replace the exact contracts for sends, tag assignments and settings.
      for (const entry of entries) {
        const key = `${entry.method} ${entry.path}`
        if (!(routes.has(key) || byTool.has(entry.tool))) {
          routes.set(key, entry)
          byTool.set(entry.tool, entry)
          publicOperations.set(entry.tool, entry)
          allowedMcpOperations.push(entry)
        }
      }
    })
    .catch((error: unknown) => {
      catalogReady = undefined
      throw error
    })
  return catalogReady
}

export const getJavisMcpTool = (tool: string) => byTool.get(tool)
export const isCatalogOperation = (tool: string) => publicOperations.has(tool)

// The method and path come from the matched oRPC procedure, not the request URL.
export function matchJavisMcpRoute(
  method: string | undefined,
  path: string | undefined,
): JavisMcpRoute | undefined {
  if (!(method && path)) {
    return
  }
  return routes.get(`${method} ${path}`)
}

export function isJavisMcpRouteAllowed(
  access: McpAccess,
  method: string | undefined,
  path: string | undefined,
): boolean {
  const route = matchJavisMcpRoute(method, path)
  return Boolean(route && (route.access === "read" || access === "manage"))
}

export function getJavisMcpMutationOperationId(
  tool: string,
): string | undefined {
  const route = byTool.get(tool)
  return route?.access === "manage" ? route.operationId : undefined
}

const reservedFields = new Set([
  "_confirm",
  "__proto__",
  "constructor",
  "prototype",
  "workspaceId",
  "workspace_id",
])
export function isJavisMcpMutationInputAllowed(
  tool: string,
  input: unknown,
): boolean {
  const dedicated = mutationRoutes.get(tool)
  const route = dedicated ?? publicOperations.get(tool)
  if (
    !route ||
    byTool.get(tool)?.access !== "manage" ||
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    return false
  }
  if (tool === "contacts_add_tags") {
    return tagAttachment.safeParse(input).success
  }
  const fields = Object.keys(input)
  return (
    (!dedicated || fields.some((field) => field !== "id")) &&
    fields.every(
      (field) => route.fields.includes(field) && !reservedFields.has(field),
    ) &&
    (route.required?.every((field) => Object.hasOwn(input, field)) ?? true)
  )
}
