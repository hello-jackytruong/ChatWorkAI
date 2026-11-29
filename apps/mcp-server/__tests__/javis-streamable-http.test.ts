import { createServer, type RequestListener } from "node:http"
import { expect, test, vi } from "vitest"

const workspaceId = "123"
const readToken = "javis.fixture.read"
const writeToken = "javis.fixture.approved"
const tag = { name: "Khách VIP" }

async function startServer(listener: RequestListener) {
  const server = createServer(listener)
  const { promise, resolve } = Promise.withResolvers<void>()
  server.listen(0, "127.0.0.1", resolve)
  await promise
  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP address for the test server")
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      const stopped = Promise.withResolvers<void>()
      server.close((error) =>
        error ? stopped.reject(error) : stopped.resolve(),
      )
      server.closeAllConnections()
      await stopped.promise
    },
  }
}

const tagsSpec = {
  paths: {
    "/v1/tags": {
      get: { operationId: "tags.list", summary: "Get all tags" },
      post: {
        operationId: "tags.create",
        summary: "Create tag",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
              },
            },
          },
        },
      },
    },
  },
}

type McpToolResult = {
  isError?: boolean
  content: { type: "text"; text: string }[]
}

async function readToolResponse(response: Response) {
  expect(response.status).toBe(200)
  const body = await response.text()
  const payload = response.headers
    .get("content-type")
    ?.includes("text/event-stream")
    ? body
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6)
    : body
  if (!payload) {
    throw new Error("Missing Streamable HTTP tool response")
  }
  const envelope = JSON.parse(payload) as { result: McpToolResult }
  return {
    isError: envelope.result.isError,
    text: envelope.result.content[0].text,
  }
}

test("Streamable HTTP forwards the Javis bearer and workspace, and requires MCP confirmation for a write", async () => {
  vi.resetModules()
  const upstreamCalls: {
    path?: string
    method?: string
    token?: string
    workspace?: string
  }[] = []
  const mutations: unknown[] = []
  const builder = await startServer(async (request, response) => {
    response.setHeader("content-type", "application/json")
    const json = (value: unknown, status = 200) => {
      response.statusCode = status
      response.end(JSON.stringify(value))
    }
    const token = request.headers.authorization
    const workspace = request.headers["x-workspace-id"]
    if (request.url === "/api/public-spec.json") {
      json({ ...tagsSpec, servers: [{ url: "https://builder:3000/api" }] })
      return
    }
    upstreamCalls.push({
      path: request.url,
      method: request.method,
      token,
      workspace: typeof workspace === "string" ? workspace : undefined,
    })
    const isApproved = token === `Bearer ${writeToken}`
    if (
      workspace !== workspaceId ||
      (!isApproved && token !== `Bearer ${readToken}`)
    ) {
      json({ message: "Invalid delegated principal" }, 401)
      return
    }
    if (request.url === "/api/v1/token") {
      json({
        workspaceId,
        permission: isApproved ? "full" : "read_only",
        scopes: ["contacts"],
      })
      return
    }
    if (request.url === "/api/v1/tags" && request.method === "GET") {
      json({ data: [] })
      return
    }
    if (
      request.url === "/api/v1/tags" &&
      request.method === "POST" &&
      isApproved
    ) {
      const chunks: Buffer[] = []
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk))
      }
      const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      mutations.push(input)
      json({ id: "42", name: tag.name }, 201)
      return
    }
    json({ message: "Operation outside the delegated scope" }, 403)
  })

  vi.stubEnv("CHATBOTX_API_URL", `${builder.url}/api`)
  vi.stubEnv("CHATBOTX_MCP_OAUTH_ENABLED", "true")
  vi.stubEnv("CHATBOTX_MCP_MESSAGES_PATH", "/mcp/messages")
  vi.stubEnv("CHATBOTX_API_KEY", "")
  try {
    const { loadOpenApiSpec } = await import("../src/openapi-loader")
    const { createMcpServer } = await import("../src/server/create-mcp-server")
    const { createRequestListener } = await import("../src/server/sse-server")
    await loadOpenApiSpec()
    const mcp = await startServer(createRequestListener(createMcpServer))
    try {
      const url = `${mcp.url}/mcp/messages`
      const post = (
        body: Record<string, unknown>,
        token = readToken,
        sessionId?: string,
      ) =>
        fetch(url, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "x-workspace-id": workspaceId,
            ...(sessionId && {
              "mcp-session-id": sessionId,
              "mcp-protocol-version": "2025-03-26",
            }),
          },
          body: JSON.stringify({ jsonrpc: "2.0", ...body }),
        })

      const connect = async (token: string) => {
        const initialize = await post(
          {
            id: 1,
            method: "initialize",
            params: {
              capabilities: {},
              clientInfo: { name: "javis-test", version: "1.0.0" },
              protocolVersion: "2025-03-26",
            },
          },
          token,
        )
        expect(initialize.status).toBe(200)
        await initialize.text()
        const sessionId = initialize.headers.get("mcp-session-id") ?? undefined
        expect(sessionId).toBeTruthy()
        const initialized = await post(
          { method: "notifications/initialized" },
          token,
          sessionId,
        )
        expect(initialized.status).toBe(202)

        return async (
          id: number,
          name: string,
          args: Record<string, unknown>,
        ) =>
          readToolResponse(
            await post(
              {
                id,
                method: "tools/call",
                params: {
                  name: "call_tool",
                  arguments: { name, arguments: args },
                },
              },
              token,
              sessionId,
            ),
          )
      }
      const tool = await connect(readToken)

      expect(JSON.parse((await tool(2, "tags_list", {})).text)).toEqual({
        data: [],
      })
      expect(upstreamCalls).toContainEqual({
        path: "/api/v1/tags",
        method: "GET",
        token: `Bearer ${readToken}`,
        workspace: workspaceId,
      })
      const preview = await tool(3, "tags_create", tag)
      expect(preview.isError).toBe(true)
      expect(JSON.parse(preview.text)).toMatchObject({
        code: "CONFIRMATION_REQUIRED",
        proposed: tag,
        tool: "tags_create",
      })
      expect(upstreamCalls.some(({ method }) => method === "POST")).toBe(false)
      const rejected = await tool(4, "tags_create", { ...tag, _confirm: true })
      expect(rejected.isError).toBe(true)
      expect(rejected.text).toContain("403")
      expect(mutations).toEqual([])
      const approvedTool = await connect(writeToken)
      const approved = await approvedTool(5, "tags_create", {
        ...tag,
        _confirm: true,
      })
      expect(approved.isError).toBeUndefined()
      expect(JSON.parse(approved.text)).toEqual({ id: "42", name: tag.name })
      expect(mutations).toEqual([tag])
      expect(upstreamCalls.at(-1)).toEqual({
        path: "/api/v1/tags",
        method: "POST",
        token: `Bearer ${writeToken}`,
        workspace: workspaceId,
      })
    } finally {
      await mcp.close()
    }
  } finally {
    vi.unstubAllEnvs()
    await builder.close()
  }
})
