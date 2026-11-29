// @vitest-environment node
import { NextRequest } from "next/server"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { proxy } from "@/proxy"

const env = vi.hoisted(() => ({
  MCP_PROXY_URL: "http://mcp:3333/mcp/" as string | undefined,
}))

vi.mock("@/env", () => ({ env }))
vi.mock("@/lib/auth/auth", () => ({ auth: { api: { getSession: vi.fn() } } }))
vi.mock("@/lib/log", () => ({ httpLogger: { info: vi.fn() } }))

beforeEach(() => {
  env.MCP_PROXY_URL = "http://mcp:3333/mcp/"
})

describe("MCP proxy", () => {
  test.each([
    ["GET", "sse"],
    ["POST", "messages"],
  ])("forwards %s /mcp/%s to the runtime upstream and preserves the query", async (method, path) => {
    const response = await proxy(
      new NextRequest(
        `https://builder.example.com/mcp/${path}?sessionId=mcp-session`,
        { method },
      ),
    )

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      `http://mcp:3333/mcp/${path}?sessionId=mcp-session`,
    )
  })

  test.each([
    "/mcp/unknown",
    "/.well-known/oauth-protected-resource/mcp/sse",
  ])("lets Builder handle %s", async (path) => {
    const response = await proxy(
      new NextRequest(`https://builder.example.com${path}`),
    )

    expect(response.headers.get("x-middleware-rewrite")).toBeNull()
    expect(response.headers.get("x-middleware-next")).toBe("1")
  })

  test("supports the unprefixed MCP server in local development", async () => {
    env.MCP_PROXY_URL = "http://localhost:3333"
    const response = await proxy(
      new NextRequest("http://localhost:3123/mcp/messages"),
    )

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "http://localhost:3333/messages",
    )
  })
})
