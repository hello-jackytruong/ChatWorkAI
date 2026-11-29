// @vitest-environment node
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer, type RequestListener } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { expect, test, vi } from "vitest"
import { POST as grant } from "@/app/api/internal/agentos/mcp-credential/route"
import { POST as credential } from "@/app/api/internal/agentos/model-credential/route"
import { POST as callback } from "@/app/api/internal/agentos/workspace-tools/route"
import { resolveJavisMcpPrincipal } from "@/features/agentos/lib/javis-mcp-principal"
import { projectWorkspaceMcpCatalog } from "@/features/agentos/lib/public-mcp-projection"
import { approveWorkspaceMcpWrite } from "@/features/agentos/lib/workspace-mcp-approval"
import { runWorkspaceAssistant } from "@/features/agentos/lib/workspace-operation"

const fixture = vi.hoisted(() => ({
  config: {
    AGENTOS_URL: "",
    MCP_PROXY_URL: "",
    AGENTOS_WORKSPACE_IDS: "11",
    AGENTOS_INTERNAL_SECRET: "local-workspace-fixture-secret-only",
    BETTER_AUTH_SECRET: "local-workspace-signing-fixture-only",
  },
  actor: { userId: "local-member", isSupportSession: false },
  state: "pending",
  groups: ["read", "send"],
  commandId: "",
}))
vi.mock("@/env", () => ({ env: fixture.config }))
vi.mock("@/lib/workspace-quota", () => ({ assertWorkspaceNotBlocked: vi.fn() }))
vi.mock("@/lib/mobile-auth/resolve-mobile-principal", () => ({
  toSessionUser: (user: unknown) => user,
}))
vi.mock("@/lib/public-api/member-scope", () => ({
  assertConversationAccessForCaller: (_ctx: unknown, id: string) => {
    if (id !== "23") {
      throw new Error("Unknown conversation")
    }
    return { id, contactId: "7", sourceId: null }
  },
}))
vi.mock("@chatbotx.io/business", () => ({
  userService: { findById: async () => ({ id: "local-member" }) },
  isWorkspaceScheduledForDeletion: () => false,
  workspaceMemberService: {
    findMembership: async () => ({
      role: "owner",
      permissions: { superAdmin: true },
      workspace: { id: "11", ownerId: "1", timezone: "Asia/Ho_Chi_Minh" },
    }),
  },
  aiAgentService: {
    findByIdForWorkspace: async () => ({
      id: "41",
      name: "Local",
      models: [{ provider: "openai", model: "gpt-4o-mini" }],
      javisMcpGroups: fixture.groups,
    }),
  },
  integrationOpenAIService: {
    findByWorkspaceId: async () => ({
      auth: { authType: "secretText", secretText: "fixture-key" },
    }),
  },
  contactInboxService: {
    findByIdForWorkspace: async () => ({
      id: "31",
      contactId: "7",
      inboxId: "6",
      contactKind: "person",
      channel: "zaloAccount",
      sourceId: "local-person",
    }),
  },
  contactService: {
    findByIdOrFail: async () => ({ id: "7", fullName: "Local Recipient" }),
  },
  inboxService: {
    findByIdOrFail: async () => ({ id: "6", name: "Local Inbox" }),
  },
}))
vi.mock("@chatbotx.io/business/zalo-account", () => ({
  zaloAccountService: { findByInboxId: async () => ({ id: "9" }) },
}))
vi.mock("@chatbotx.io/business/zalo-account/canonical-send", () => ({
  zaloAccountCanonicalSendService: {
    getOutcome: async (q: { commandId: string }) => ({
      commandId: fixture.commandId,
      status: q.commandId === fixture.commandId ? fixture.state : "unknown",
      messageId: "90",
      messageIds: fixture.state === "applied" ? ["provider-ack-90"] : [],
    }),
  },
}))

async function listen(listener: RequestListener) {
  const server = createServer(listener)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP")
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      const done = once(server, "close")
      server.close()
      server.closeAllConnections()
      await done
    },
  }
}
const routes = new Map([
  ["/api/internal/agentos/mcp-credential", grant],
  ["/api/internal/agentos/model-credential", credential],
  ["/api/internal/agentos/workspace-tools", callback],
])
const runtimePortPattern = /workspace_port=(\d+)/
const sendPath = "/v1/conversations/{conversationId}/messages"
const messageText = "Local test delivery"
const stockRoute = "/v1/inventory-bins"
const stockTool = "inventory_bins_list"
const stockQuestion = "List inventory bins for this workspace."
const spec = {
  paths: {
    [stockRoute]: {
      get: {
        operationId: "inventoryBins.list",
        summary: "List inventory bins",
        tags: ["Inventory bins"],
        "x-mcp": { scope: "ecommerce", readOnlyHint: true, hitlPolicy: "none" },
      },
    },
    [sendPath]: {
      post: {
        operationId: "messages.create",
        summary: "Send message",
        parameters: [
          {
            in: "path",
            name: "conversationId",
            required: true,
            schema: { type: "string" },
          },
        ],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  inboxId: { type: "string" },
                  clientId: { type: "string" },
                  text: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
  },
}
function completion(first: boolean) {
  const message = first
    ? {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "fixture-send",
            type: "function",
            function: {
              name: "prepare_message",
              arguments: JSON.stringify({
                conversation_id: "23",
                contact_id: "7",
                contact_inbox_id: "31",
                text: messageText,
              }),
            },
          },
        ],
      }
    : { role: "assistant", content: "I have sent the message." }
  return {
    id: "offline",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini",
    choices: [
      { index: 0, message, finish_reason: first ? "tool_calls" : "stop" },
    ],
  }
}

function stockCompletion(messages: { role: string; content: unknown }[]) {
  const count = messages.filter((message) => message.role === "tool").length
  const step =
    count === 0
      ? { name: "search_tools", arguments: { query: "list inventory bins" } }
      : {
          name: "call_tool",
          arguments: { operation: stockTool, arguments: {} },
        }
  const tool = count < 2
  return {
    id: "offline",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        finish_reason: tool ? "tool_calls" : "stop",
        message: tool
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `inventory-${count}`,
                  type: "function",
                  function: {
                    name: step.name,
                    arguments: JSON.stringify(step.arguments),
                  },
                },
              ],
            }
          : {
              role: "assistant",
              content: "I checked the available inventory bins.",
            },
      },
    ],
  }
}

test.skipIf(process.env.AGENTOS_LOCAL_WORKSPACE_E2E !== "1")(
  "workspace chat verifies a channel receipt and discovers a new scoped public API through MCP",
  async () => {
    let sent = 0
    let inventoryReads = 0
    const failures: string[] = []
    const upstream = await listen(async (req, res) => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk))
        }
        const raw = Buffer.concat(chunks).toString()
        const data = raw ? JSON.parse(raw) : {}
        const path = req.url ?? ""
        res.setHeader("content-type", "application/json")
        const route = routes.get(path)
        if (route) {
          const reply = await route(
            new Request(`http://builder:3000${path}`, {
              method: "POST",
              headers: {
                host: "builder:3000",
                authorization: req.headers.authorization ?? "",
              },
              body: raw,
            }),
          )
          res.statusCode = reply.status
          res.end(await reply.text())
        } else if (path === "/v1/chat/completions") {
          res.end(
            JSON.stringify(
              JSON.stringify(data.messages).includes(stockQuestion)
                ? stockCompletion(data.messages)
                : completion(data.messages.at(-1).role !== "tool"),
            ),
          )
        } else if (path === "/api/public-spec.json?view=javis") {
          res.end(JSON.stringify(projectWorkspaceMcpCatalog(spec)))
        } else if (path === "/api/public-spec.json") {
          res.end(JSON.stringify(spec))
        } else {
          const introspect = path === "/api/v1/token"
          const stock = path === `/api${stockRoute}`
          const input =
            introspect || stock ? {} : { ...data, conversationId: "23" }
          let contractPath = sendPath
          if (introspect) {
            contractPath = "/v1/token"
          }
          if (stock) {
            contractPath = stockRoute
          }
          const principal = await resolveJavisMcpPrincipal({
            token: (req.headers.authorization ?? "").slice(7),
            requestedWorkspaceId: String(req.headers["x-workspace-id"]),
            method: req.method,
            path: contractPath,
            input,
          })
          if (stock) {
            expect(principal.apiToken.scopes).toEqual(["ecommerce"])
            inventoryReads++
            res.end(
              JSON.stringify({ data: [{ id: "12", name: "North warehouse" }] }),
            )
          } else if (introspect) {
            res.end(
              JSON.stringify({ ...principal.apiToken, workspaceId: "11" }),
            )
          } else {
            expect(path).toBe("/api/v1/conversations/23/messages")
            expect(principal.approvalId).toBeTruthy()
            expect(input).toMatchObject({
              text: messageText,
              conversationId: "23",
              inboxId: "6",
            })
            fixture.commandId = input.clientId
            sent++
            res.statusCode = 201
            res.end(
              JSON.stringify({
                id: "90",
                conversationId: "23",
                contactInboxId: "31",
              }),
            )
          }
        }
      } catch (error) {
        failures.push(String(error))
        res.statusCode = 500
        res.end("{}")
      }
    })
    vi.stubEnv("PORT", new URL(upstream.url).port)
    vi.stubEnv("CHATBOTX_API_URL", `${upstream.url}/api`)
    vi.stubEnv("CHATBOTX_MCP_MESSAGES_PATH", "/mcp/messages")
    vi.stubEnv("CHATBOTX_API_KEY", "")
    let mcp: Awaited<ReturnType<typeof listen>> | undefined
    let child: ReturnType<typeof spawn> | undefined
    try {
      const { loadOpenApiSpec } = await import(
        "../../mcp-server/src/openapi-loader"
      )
      const { createMcpServer } = await import(
        "../../mcp-server/src/server/create-mcp-server"
      )
      const { createRequestListener } = await import(
        "../../mcp-server/src/server/sse-server"
      )
      await loadOpenApiSpec()
      mcp = await listen(createRequestListener(createMcpServer))
      fixture.config.MCP_PROXY_URL = `${mcp.url}/mcp`
      child = spawn(
        "uv",
        ["run", "--frozen", "python", "tests/workspace_peer.py"],
        {
          cwd: "../agentos",
          env: {
            ...process.env,
            PYTHONPATH: ".",
            AGENTOS_WORKSPACE_IDS: "11",
            AGENTOS_INTERNAL_SECRET: fixture.config.AGENTOS_INTERNAL_SECRET,
            AGENTOS_BUILDER_URL: upstream.url,
            AGENTOS_MCP_URL: `${mcp.url}/mcp/messages`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      )
      let log = ""
      child.stdout?.on("data", (chunk) => {
        log += String(chunk)
      })
      child.stderr?.on("data", (chunk) => {
        log += String(chunk)
      })
      await vi.waitFor(
        () => {
          const match = log.match(runtimePortPattern)
          if (!match) {
            throw new Error(log.slice(-1000))
          }
          fixture.config.AGENTOS_URL = `http://127.0.0.1:${match[1]}`
        },
        { timeout: 20_000, interval: 100 },
      )
      await vi.waitFor(
        async () =>
          expect((await fetch(`${fixture.config.AGENTOS_URL}/readyz`)).ok).toBe(
            true,
          ),
        { timeout: 20_000 },
      )
      const thread = { workspaceId: "11", threadId: crypto.randomUUID() }
      const start = await runWorkspaceAssistant(
        {
          ...thread,
          action: "chat",
          message:
            "Send Local test delivery to Local Recipient on the selected inbox",
          agentId: "41",
          requestId: crypto.randomUUID(),
        },
        fixture.actor,
      )
      const turnId = start.turns?.[0].id
      if (!turnId) {
        throw new Error("Expected a persisted turn")
      }
      const wait = async (status: string) =>
        vi.waitFor(
          async () => {
            const result = await runWorkspaceAssistant(
              { ...thread, action: "history" },
              fixture.actor,
            )
            const turn = result.turns?.[0]
            if (!turn) {
              throw new Error("Missing turn")
            }
            expect(
              turn.steps?.[0]?.status,
              JSON.stringify({ turn, failures, log: log.slice(-900) }),
            ).toBe(status)
            if (status === "pending") {
              // The tool can persist its proposal before the model finishes the turn.
              expect(turn.status).toBe("answered")
              expect(turn.model_calls).toBe(2)
            }
            return turn
          },
          { timeout: 16_000, interval: 250 },
        )
      const pending = await wait("pending")
      expect(pending.text).not.toContain("I have sent")
      expect(sent).toBe(0)
      const stepId = pending.steps?.[0]?.id
      if (!stepId) {
        throw new Error("Expected a pending operation")
      }
      const approval = { ...thread, turnId, stepId }
      expect(
        await approveWorkspaceMcpWrite(approval, fixture.actor),
        failures.join("\n"),
      ).toEqual({ status: "queued" })
      expect(sent).toBe(1)
      await expect(
        approveWorkspaceMcpWrite(approval, fixture.actor),
      ).rejects.toMatchObject({ code: "CONFLICT" })
      fixture.state = "applied"
      const finished = await wait("succeeded")
      expect(JSON.stringify(finished.steps)).toContain("provider-ack-90")
      expect(sent).toBe(1)
      for (const enabled of [true, false]) {
        fixture.groups = enabled ? ["api_ecommerce"] : ["read"]
        const scope = { workspaceId: "11", threadId: crypto.randomUUID() }
        await runWorkspaceAssistant(
          {
            ...scope,
            action: "chat",
            message: stockQuestion,
            agentId: "41",
            requestId: crypto.randomUUID(),
          },
          fixture.actor,
        )
        const finishedRead = await vi.waitFor(
          async () => {
            const history = await runWorkspaceAssistant(
              { ...scope, action: "history" },
              fixture.actor,
            )
            const turn = history.turns?.[0]
            expect(
              turn?.status,
              JSON.stringify({ turn, failures, log: log.slice(-900) }),
            ).toBe("answered")
            return turn
          },
          { timeout: 16_000, interval: 250 },
        )
        const trace = finishedRead?.steps ?? []
        const discovery = trace.find((step) => step.tool === "search_tools")
        expect(discovery?.status).toBe("succeeded")
        expect(JSON.stringify(discovery?.result).includes(stockTool)).toBe(
          enabled,
        )
        expect(
          trace.some(
            (step) => step.tool === stockTool && step.status === "succeeded",
          ),
        ).toBe(enabled)
        expect(inventoryReads).toBe(1)
      }
      expect(failures).toEqual([])
    } finally {
      if (child && child.exitCode === null) {
        const done = once(child, "exit")
        child.kill("SIGTERM")
        await Promise.race([done, delay(3500)])
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL")
        }
      }
      await mcp?.close()
      await upstream.close()
      vi.unstubAllEnvs()
    }
  },
  75_000,
)
