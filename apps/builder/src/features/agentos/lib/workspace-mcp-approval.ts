import { createMCPClient } from "@ai-sdk/mcp"
import { ORPCError } from "@orpc/server"
import { z } from "zod"
import { env } from "@/env"
import { fingerprintInput } from "@/lib/idempotency/api-idempotency"
import type { Actor } from "./access"
import { issueJavisMcpToken } from "./javis-mcp-token"
import {
  getJavisMcpMutationOperationId,
  isJavisMcpMutationInputAllowed,
} from "./mcp-catalog"
import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "./workspace-access"
import { revalidateWorkspaceSend } from "./workspace-send"

type Approval = {
  decision?: "approve" | "cancel"
  workspaceId: string
  threadId: string
  turnId: string
  stepId: string
}

type WriteStatus = "succeeded" | "queued" | "failed" | "unknown"
const acceptedSend = z.object({
  id: z.string(),
  contactInboxId: z.string(),
  conversationId: z.string(),
})

const trailingSlash = /\/$/u

const claimSchema = z.object({
  agent_id: z.string(),
  tool: z.string().max(100),
  arguments: z.record(z.string(), z.unknown()),
  current_state: z.unknown().optional(),
})

const mcpReply = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ text: z.string().optional() })).min(1),
})

function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : item,
  )
}

const apiErrorLine = /^Error (401|403|404|422):\n/u
const beforeSendErrors = new Map([
  ["UNAUTHORIZED", 401],
  ["INVALID_CHATBOT_TOKEN", 401],
  ["FORBIDDEN", 403],
  ["trialExpired", 403],
  ["macLimitReached", 403],
  ["NOT_FOUND", 404],
  ["invalidRequestData", 422],
  ["PILOT_MODEL_REQUIRED", 422],
])
const changedDestinations = new Set([
  "Approved message recipient changed",
  "Conversation not found",
  "Inbox not found",
  "Zalo Account not found",
])
const builderError = z.object({
  code: z.string(),
  status: z.number(),
  message: z.string(),
})
function refusedBeforeSend(text: string | undefined) {
  const line = text && apiErrorLine.exec(text)
  if (!line) {
    return false
  }
  try {
    const { code, status, message } = builderError.parse(
      JSON.parse(text.slice(line[0].length)),
    )
    return (
      status === Number(line[1]) &&
      (beforeSendErrors.get(code) === status ||
        (status === 404 &&
          code === "notFound" &&
          changedDestinations.has(message)))
    )
  } catch {
    return false
  }
}

async function callConfirmedTool(
  endpoint: URL,
  token: string,
  workspaceId: string,
  tool: string,
  args: Record<string, unknown>,
  approvalId: string,
  expectedState: unknown,
) {
  const client = await createMCPClient({
    maxRetries: 0,
    transport: {
      type: "http",
      url: endpoint.toString(),
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "x-workspace-id": workspaceId,
      },
    },
  })
  try {
    const tools = await client.tools()
    const call = tools.call_tool?.execute
    if (!call) {
      throw new ORPCError("BAD_GATEWAY")
    }
    const options = {
      context: {},
      toolCallId: approvalId,
      messages: [],
      abortSignal: AbortSignal.timeout(35_000),
    }
    const read = {
      tags_update: ["tags_get", { idOrName: args.id }],
      working_hours_update: ["working_hours_get", { id: args.id }],
      workspace_settings_update: ["workspace_settings_get", {}],
    } as const
    if (Object.hasOwn(read, tool)) {
      const [name, input] = read[tool as keyof typeof read]
      const reply = mcpReply.safeParse(
        await call({ name, arguments: input }, options),
      )
      if (!reply.success || reply.data.isError || expectedState === undefined) {
        return { status: "failed" as const }
      }
      try {
        const current = JSON.parse(reply.data.content[0].text ?? "")
        if (canonicalJson(current) !== canonicalJson(expectedState)) {
          return { status: "failed" as const }
        }
      } catch {
        return { status: "failed" as const }
      }
    }
    const reply = mcpReply.safeParse(
      await call(
        { name: tool, arguments: { ...args, _confirm: true } },
        options,
      ),
    )
    if (!reply.success) {
      return { status: "unknown" as const }
    }
    if (reply.data.isError) {
      if (
        tool === "messages_create" &&
        refusedBeforeSend(reply.data.content[0].text)
      ) {
        return {
          status: "failed" as const,
          result: {
            code: "send_refused_before_dispatch",
            commandId: args.clientId,
          },
        }
      }
      return { status: "unknown" as const }
    }
    if (tool === "messages_create") {
      const message = acceptedSend.safeParse(
        JSON.parse(reply.data.content[0].text ?? "null"),
      )
      if (
        !message.success ||
        message.data.conversationId !== args.conversationId ||
        message.data.contactInboxId !==
          (expectedState as { contactInboxId: string }).contactInboxId
      ) {
        return { status: "unknown" as const }
      }
      return {
        status: "queued" as const,
        result: { messageId: message.data.id, commandId: args.clientId },
      }
    }
    return {
      status: "succeeded" as const,
      result: reply.data.content[0].text?.slice(0, 4096),
    }
  } finally {
    await client.close().catch(() => undefined)
  }
}

export async function approveWorkspaceMcpWrite(input: Approval, actor: Actor) {
  const runtimeUrl = env.AGENTOS_URL
  const secret = env.AGENTOS_INTERNAL_SECRET
  const mcpUrl = env.MCP_PROXY_URL
  if (
    actor.isSupportSession ||
    !runtimeUrl ||
    !secret ||
    (!mcpUrl && input.decision !== "cancel")
  ) {
    throw new ORPCError("NOT_FOUND")
  }

  const { workspaceId, threadId, turnId, stepId } = input
  await authorizeWorkspaceAssistant(workspaceId, actor.userId)
  const scope = {
    workspace_id: workspaceId,
    user_id: actor.userId,
    thread_id: threadId,
    turn_id: turnId,
    step_id: stepId,
  }
  const post = (
    operation: "claim-write" | "cancel-write" | "settle-write",
    result?: {
      status: WriteStatus
      result?: unknown
    },
  ) =>
    fetch(new URL(`/workspace/${operation}`, runtimeUrl), {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...scope, ...result }),
      signal: AbortSignal.timeout(10_000),
    })
  const claim = await post(
    input.decision === "cancel" ? "cancel-write" : "claim-write",
  ).catch(() => {
    throw new ORPCError("BAD_GATEWAY")
  })
  if (!claim.ok) {
    if (claim.status === 409) {
      throw new ORPCError("CONFLICT")
    }
    if (claim.status === 404) {
      throw new ORPCError("NOT_FOUND")
    }
    throw new ORPCError("BAD_GATEWAY")
  }

  if (input.decision === "cancel") {
    return { status: "canceled" as const }
  }

  let status: WriteStatus = "failed"
  let result: unknown
  const proposed = claimSchema.safeParse(await claim.json().catch(() => null))
  if (proposed.success) {
    const { tool, arguments: args } = proposed.data
    const operationId = getJavisMcpMutationOperationId(tool)
    if (mcpUrl && operationId && isJavisMcpMutationInputAllowed(tool, args)) {
      try {
        const agent = await resolveWorkspaceAgent(
          workspaceId,
          proposed.data.agent_id,
        )
        let recipientVersion: string | undefined
        if (tool === "messages_create") {
          if (!agent.mcpGroups.includes("send")) {
            throw new ORPCError("FORBIDDEN")
          }
          const pinned = await revalidateWorkspaceSend(
            workspaceId,
            actor,
            agent.id,
            proposed.data.current_state,
            args,
          )
          recipientVersion = pinned.version
        }
        const token = await issueJavisMcpToken({
          workspace_id: workspaceId,
          user_id: actor.userId,
          agent_id: agent.id,
          run_id: turnId,
          access: "manage",
          mutation: {
            operationId,
            ...(recipientVersion && { recipientVersion }),
            approvalId: stepId,
            inputHash: await fingerprintInput(args),
          },
        })
        status = "unknown"
        const url = new URL(mcpUrl)
        url.pathname = `${url.pathname.replace(trailingSlash, "")}/messages`
        const outcome = await callConfirmedTool(
          url,
          token.access_token,
          workspaceId,
          tool,
          args,
          stepId,
          proposed.data.current_state,
        )
        status = outcome.status
        result = outcome.result
      } catch {
        // A failure after dispatch can have an effect. Never repeat it automatically.
      }
    }
  }

  const settled = await post("settle-write", { status, result }).catch(
    () => null,
  )
  if (!settled?.ok) {
    throw new ORPCError("BAD_GATEWAY")
  }
  return { status }
}
