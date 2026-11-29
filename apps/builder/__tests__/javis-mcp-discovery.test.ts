// @vitest-environment node
import { expect, test } from "vitest"
import { projectWorkspaceMcpCatalog } from "@/features/agentos/lib/public-mcp-projection"

test("a new workspace resource is discovered with its public names, inputs and permissions", () => {
  const operation = {
    operationId: "serviceTickets.addNote",
    "x-mcp": { scope: "contacts", hitlPolicy: "confirm_diff" },
    parameters: [{ in: "path", name: "id", required: true }],
    requestBody: {
      content: {
        "application/json": {
          schema: {
            properties: { body: { type: "string" } },
            required: ["body"],
          },
        },
      },
    },
  }
  const spec = {
    paths: { "/v1/service-tickets/{id}/notes": { post: operation } },
  }
  expect(projectWorkspaceMcpCatalog(spec)).toEqual([
    {
      tool: "service_tickets_add_note",
      operationId: operation.operationId,
      path: "/v1/service-tickets/{id}/notes",
      access: "manage",
      method: "POST",
      scopes: ["contacts"],
      fields: ["body", "id"],
      required: ["body", "id"],
    },
  ])
  for (const restricted of [
    { deprecated: true },
    { requestBody: { content: { "multipart/form-data": { schema: {} } } } },
    { responses: { "202": {} } },
    {
      responses: {
        "200": {
          content: {
            "application/json": {
              schema: { properties: { refreshToken: { type: "string" } } },
            },
          },
        },
      },
    },
    { security: [{ channelApiToken: [] }] },
    { "x-mcp": { scope: "contacts", workspaceDelegation: "deny" } },
    { "x-mcp": { scope: "contacts", hitlPolicy: "confirm_outbound" } },
    { "x-mcp": {} },
  ]) {
    expect(
      projectWorkspaceMcpCatalog({
        paths: {
          "/v1/service-tickets/{id}/notes": {
            post: { ...operation, ...restricted },
          },
        },
      }),
    ).toEqual([])
  }
})
