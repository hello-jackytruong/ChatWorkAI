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

type Approval = {
  workspaceId: string
  threadId: string
  turnId: string
  stepId: string
}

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
    if (!reply.success || reply.data.isError) {
      return { status: "unknown" as const }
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
  if (actor.isSupportSession || !runtimeUrl || !secret || !env.MCP_PROXY_URL) {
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
    operation: "claim-write" | "settle-write",
    result?: {
      status: "succeeded" | "failed" | "unknown"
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
  const claim = await post("claim-write").catch(() => {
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

  let status: "succeeded" | "failed" | "unknown" = "failed"
  let result: unknown
  const proposed = claimSchema.safeParse(await claim.json().catch(() => null))
  if (proposed.success) {
    const { tool, arguments: args } = proposed.data
    const operationId = getJavisMcpMutationOperationId(tool)
    if (operationId && isJavisMcpMutationInputAllowed(tool, args)) {
      try {
        const agent = await resolveWorkspaceAgent(
          workspaceId,
          proposed.data.agent_id,
        )
        const token = await issueJavisMcpToken({
          workspace_id: workspaceId,
          user_id: actor.userId,
          agent_id: agent.id,
          run_id: turnId,
          access: "manage",
          mutation: {
            operationId,
            approvalId: stepId,
            inputHash: await fingerprintInput(args),
          },
        })
        status = "unknown"
        const url = new URL(env.MCP_PROXY_URL)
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
