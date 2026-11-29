import { describe, expect, test } from "vitest"
import {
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
    ["DELETE", "/v1/tags/{id}"],
    ["PUT", "/v1/working-hours/{id}/members"],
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
