import { describe, expect, test, vi } from "vitest"
import {
  ensurePublicCatalog,
  getJavisMcpMutationOperationId,
  isJavisMcpMutationInputAllowed,
  isJavisMcpRouteAllowed,
  matchJavisMcpRoute,
} from "@/features/agentos/lib/mcp-catalog"

describe("Javis MCP delegation catalog", () => {
  test("authorizes introspection and exact read templates with their public scopes", () => {
    expect(matchJavisMcpRoute("GET", "/v1/token")).toEqual({
      access: "read",
      operationId: "token.get",
      scopes: ["contacts"],
      tool: "token_get",
    })
    expect(
      matchJavisMcpRoute("GET", "/v1/analytics/inbound-contacts-by-channel"),
    ).toEqual({
      access: "read",
      operationId: "analytics.inboundContactsByChannel",
      scopes: ["analytics"],
      tool: "analytics_inbound_contacts_by_channel",
    })
    expect(
      matchJavisMcpRoute("GET", "/v1/contacts/{identifier}/messages"),
    ).toEqual({
      access: "read",
      operationId: "contacts.listMessages",
      scopes: ["inbox"],
      tool: "contacts_list_messages",
    })
    expect(
      isJavisMcpRouteAllowed("read", "GET", "/v1/working-hours/{id}"),
    ).toBe(true)
  })

  test("grants writes only to manage delegates and approved operation IDs", () => {
    expect(isJavisMcpRouteAllowed("read", "POST", "/v1/tags")).toBe(false)
    expect(isJavisMcpRouteAllowed("manage", "POST", "/v1/tags")).toBe(true)
    expect(isJavisMcpRouteAllowed("manage", "GET", "/v1/tags")).toBe(true)
    expect(getJavisMcpMutationOperationId("tags_update")).toBe("tags.update")
    expect(getJavisMcpMutationOperationId("working_hours_update")).toBe(
      "workingHours.update",
    )
    expect(getJavisMcpMutationOperationId("workspace_settings_update")).toBe(
      "workspaceSettings.update",
    )
    expect(getJavisMcpMutationOperationId("messages_create")).toBe(
      "messages.create",
    )
    expect(getJavisMcpMutationOperationId("toString")).toBeUndefined()
  })

  test.each([
    ["DELETE", "/v1/connections/{id}"],
    ["PUT", "/v1/workspace/settings"],
    ["GET", "/v1/workspace/tokens"],
    ["GET", "/v1/analytics/inbound-contacts-by-channel?workspaceId=2"],
    ["GET", "/v1/tags/123"],
    ["GET", undefined],
    [undefined, "/v1/tags"],
  ])("denies unsupported method/path pair %s %s", (method, path) => {
    expect(isJavisMcpRouteAllowed("manage", method, path)).toBe(false)
  })

  test("only delegates a pinned plain-text send with a durable command ID", () => {
    const input = {
      conversationId: "7",
      inboxId: "6",
      clientId: "8",
      text: "Hello",
    }
    expect(isJavisMcpMutationInputAllowed("messages_create", input)).toBe(true)
    expect(
      isJavisMcpMutationInputAllowed("messages_create", {
        conversationId: "7",
        text: "fallback",
      }),
    ).toBe(false)
    expect(
      isJavisMcpMutationInputAllowed("messages_create", {
        ...input,
        flowId: "4",
      }),
    ).toBe(false)
  })

  test("binds only user-approvable management fields and requires a real change", () => {
    expect(
      isJavisMcpMutationInputAllowed("workspace_settings_update", {
        timezone: "Asia/Ho_Chi_Minh",
      }),
    ).toBe(true)
    expect(
      isJavisMcpMutationInputAllowed("workspace_settings_update", {
        developmentMode: true,
      }),
    ).toBe(false)
    expect(
      isJavisMcpMutationInputAllowed("workspace_settings_update", {
        timezone: "UTC",
        capiLimitedDataUse: false,
      }),
    ).toBe(false)
    expect(
      isJavisMcpMutationInputAllowed("workspace_settings_update", {}),
    ).toBe(false)
    expect(
      isJavisMcpMutationInputAllowed("workspace_settings_update", {
        timezone: "UTC",
        _confirm: true,
      }),
    ).toBe(false)
    expect(
      isJavisMcpMutationInputAllowed("working_hours_create", {
        name: "Sales",
        userIds: ["123"],
      }),
    ).toBe(false)
    expect(
      isJavisMcpMutationInputAllowed("working_hours_update", {
        id: "123",
        name: "Sales",
      }),
    ).toBe(true)
    expect(
      isJavisMcpMutationInputAllowed("working_hours_update", { id: "123" }),
    ).toBe(false)
    expect(isJavisMcpMutationInputAllowed("tags_create", { name: "VIP" })).toBe(
      true,
    )
    expect(isJavisMcpMutationInputAllowed("tags_update", { name: "VIP" })).toBe(
      false,
    )
  })
})

test("allows attaching one tag to an exact contact ID only", () => {
  expect(
    matchJavisMcpRoute("POST", "/v1/contacts/{identifier}/tags")?.operationId,
  ).toBe("contacts.addTags")
  expect(
    matchJavisMcpRoute("GET", "/v1/contacts/{identifier}/tags")?.tool,
  ).toBe("contacts_list_tags")
  expect(
    isJavisMcpMutationInputAllowed("contacts_add_tags", {
      identifier: "id:21",
      tagIds: ["22"],
    }),
  ).toBe(true)
  for (const args of [
    { identifier: "email:private@example.org", tagIds: ["22"] },
    { identifier: "id:21", tagIds: ["22", "23"] },
    { identifier: "id:21", tagIds: ["x"] },
    { identifier: "id:21", tagIds: ["22"], name: "VIP" },
  ]) {
    expect(isJavisMcpMutationInputAllowed("contacts_add_tags", args)).toBe(
      false,
    )
  }
})

const catalog = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock("@/features/agentos/lib/public-mcp-catalog.server", () => ({
  loadWorkspaceMcpCatalog: catalog.load,
}))

test("coalesces concurrent discovery, retries after a load failure and preserves specialized permission checks", async () => {
  catalog.load.mockRejectedValueOnce(new Error("temporary spec failure"))
  await expect(ensurePublicCatalog()).rejects.toThrow("temporary spec failure")
  catalog.load.mockResolvedValueOnce([
    {
      method: "POST",
      path: "/v1/tags",
      operationId: "tags.create",
      tool: "tags_create",
      access: "manage",
      scopes: ["contacts"],
      fields: ["name", "arbitrary"],
      required: ["name"],
    },
    {
      method: "GET",
      path: "/v1/generated-resource",
      operationId: "generatedResource.list",
      tool: "generated_resource_list",
      access: "read",
      scopes: ["analytics"],
      fields: [],
      required: [],
    },
  ])
  await Promise.all([ensurePublicCatalog(), ensurePublicCatalog()])
  expect(catalog.load).toHaveBeenCalledTimes(2)
  expect(matchJavisMcpRoute("GET", "/v1/generated-resource")?.tool).toBe(
    "generated_resource_list",
  )
  expect(
    isJavisMcpMutationInputAllowed("tags_create", {
      name: "VIP",
      arbitrary: "x",
    }),
  ).toBe(false)
})
