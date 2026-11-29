import { resolveJavisMcpGroups } from "@chatbotx.io/database/partials"
import { expect, test } from "vitest"
import { allowsJavisMcpTool } from "@/features/agentos/lib/mcp-tool-access"

test("old assistants retain existing tools and new send access is explicit", () => {
  expect(resolveJavisMcpGroups(null)).toEqual(["read", "crm", "settings"])
  expect(resolveJavisMcpGroups([])).toEqual([])
  expect(allowsJavisMcpTool([], "token_get")).toBe(false)
  expect(allowsJavisMcpTool(["crm"], "tags_update")).toBe(true)
  expect(allowsJavisMcpTool(["crm"], "tags_get")).toBe(true)
  expect(allowsJavisMcpTool(["crm"], "contacts_list_messages")).toBe(false)
  expect(allowsJavisMcpTool(["read"], "messages_create")).toBe(false)
  expect(allowsJavisMcpTool(["send"], "messages_create")).toBe(true)
  expect(allowsJavisMcpTool(["settings"], "tags_update")).toBe(false)
})

test("send-only agents see recipient lookup without contact profiles or conversation previews", () => {
  expect(allowsJavisMcpTool(["send"], "contacts_list")).toBe(true)
  for (const tool of [
    "contacts_get",
    "conversations_get",
    "conversations_list",
  ]) {
    expect(allowsJavisMcpTool(["send"], tool)).toBe(false)
    expect(allowsJavisMcpTool(["read"], tool)).toBe(true)
  }
})
