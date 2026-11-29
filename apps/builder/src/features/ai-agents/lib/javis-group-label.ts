import type { JavisMcpGroup } from "@chatbotx.io/database/partials"

export function javisGroupLabel(group: JavisMcpGroup) {
  if (group.startsWith("api_")) {
    const scope = group.slice(4)
    return `fields.tokenScopes.${scope === "mini-apps" ? "miniApps" : scope}`
  }
  return `aiAgent.javisTools.${group}`
}
