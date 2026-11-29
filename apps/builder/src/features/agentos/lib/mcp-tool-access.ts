import type { JavisMcpGroup } from "@chatbotx.io/database/partials"
import { allowedMcpOperations } from "./mcp-catalog"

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
  if (tool === "tags_create" || tool === "tags_update") {
    return groups.includes("crm")
  }
  if (
    tool === "working_hours_create" ||
    tool === "working_hours_update" ||
    tool === "workspace_settings_update"
  ) {
    return groups.includes("settings")
  }
  if (
    !allowedMcpOperations.some(
      (route) => route.tool === tool && route.access === "read",
    )
  ) {
    return false
  }
  if (groups.includes("read")) {
    return true
  }
  if (tool === "tags_get" || tool === "tags_list") {
    return groups.includes("crm")
  }
  if (tool.startsWith("working_hours_") || tool === "workspace_settings_get") {
    return groups.includes("settings")
  }
  return groups.includes("send") && tool === "contacts_list"
}
