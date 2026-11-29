import type { JavisMcpGroup } from "@chatbotx.io/database/partials"
import { getJavisMcpTool, isCatalogOperation } from "./mcp-catalog"

// A write permission includes the small set of reads needed to verify its target.
export function allowsJavisMcpTool(groups: JavisMcpGroup[], tool: string) {
  if (!groups.length) {
    return false
  }
  if (tool === "token_get") {
    return true
  }
  if (tool === "messages_create") {
    return groups.includes("send")
  }
  const route = getJavisMcpTool(tool)
  if (!route) {
    return false
  }
  if (
    route.scopes.some((scope) =>
      groups.some((group) => group === `api_${scope}`),
    )
  ) {
    return true
  }
  if (isCatalogOperation(tool)) {
    return false
  }
  if (
    tool === "tags_create" ||
    tool === "tags_update" ||
    tool === "contacts_add_tags"
  ) {
    return groups.includes("crm")
  }
  if (
    tool === "working_hours_create" ||
    tool === "working_hours_update" ||
    tool === "workspace_settings_update"
  ) {
    return groups.includes("settings")
  }
  if (route.access !== "read") {
    return false
  }
  if (groups.includes("read")) {
    return true
  }
  if (
    tool === "tags_get" ||
    tool === "tags_list" ||
    tool === "contacts_list_tags"
  ) {
    return groups.includes("crm")
  }
  if (tool.startsWith("working_hours_") || tool === "workspace_settings_get") {
    return groups.includes("settings")
  }
  return (
    (groups.includes("send") || groups.includes("crm")) &&
    tool === "contacts_list"
  )
}
