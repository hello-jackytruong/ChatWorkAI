import { createMCPClient } from "@ai-sdk/mcp"
import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { ORPCError } from "@orpc/server"
import { z } from "zod"
import { env } from "@/env"
import { fingerprintInput } from "@/lib/idempotency/api-idempotency"
import type { Actor } from "./access"
import { issueJavisMcpToken } from "./javis-mcp-token"
import {
  ensurePublicCatalog,
  getJavisMcpMutationOperationId,
  getJavisMcpTool,
  isCatalogOperation,
  isJavisMcpMutationInputAllowed,
  tagAttachment,
} from "./mcp-catalog"
import { allowsJavisMcpTool } from "./mcp-tool-access"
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

const verifiedTag = z.object({
  id: zodBigintIdAsString(),
  name: z.string().min(1).max(255),
})
const contactTags = z.object({ data: z.array(verifiedTag) })

const claimSchema = z.object({
  agent_id: z.string(),
  tool: z.string().max(100),
  arguments: z.record(z.string(), z.unknown()),
  current_state: z.unknown().optional(),
  current_state_unavailable: z.string().optional(),
  expected_tag: verifiedTag.optional(),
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

function connectWorkspaceMcp(
  endpoint: URL,
  workspaceId: string,
  token: string,
) {
  return createMCPClient({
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
}

const previewSchema = z.object({
  code: z.literal("CONFIRMATION_REQUIRED"),
  tool: z.string(),
  proposed: z.unknown(),
  currentState: z.unknown().optional(),
  currentStateUnavailable: z.string().optional(),
})

async function currentPublicPreviewMatches(
  endpoint: URL,
  workspaceId: string,
  token: string,
  stepId: string,
  proposal: z.infer<typeof claimSchema>,
) {
  const client = await connectWorkspaceMcp(endpoint, workspaceId, token)
  try {
    const tools = await client.tools()
    const call = tools.call_tool?.execute
    if (!call) {
      return false
    }
    const reply = mcpReply.parse(
      await call(
        { name: proposal.tool, arguments: proposal.arguments },
        {
          context: {},
          toolCallId: stepId,
          messages: [],
          abortSignal: AbortSignal.timeout(35_000),
        },
      ),
    )
    if (!reply.isError) {
      return false
    }
    const preview = previewSchema.parse(JSON.parse(reply.content[0].text ?? ""))
    return (
      preview.tool === proposal.tool &&
      canonicalJson(preview.proposed) === canonicalJson(proposal.arguments) &&
      canonicalJson(preview.currentState) ===
        canonicalJson(proposal.current_state) &&
      (preview.currentState !== undefined ||
        (preview.currentStateUnavailable === "no read operation" &&
          proposal.current_state_unavailable === "no read operation"))
    )
  } finally {
    await client.close().catch(() => undefined)
  }
}

// Persist only public identifiers and short status fields needed by later tools.
const publicIdentifier = z.string().min(1).max(128).optional()
const publicOutcome = z.object({
  id: publicIdentifier,
  jobId: publicIdentifier,
  fileId: publicIdentifier,
  name: z.string().max(256).optional(),
  status: z.string().max(64).optional(),
  state: z.string().max(64).optional(),
})

const unresolvedStates = new Set([
  "accepted",
  "queued",
  "enqueued",
  "scheduled",
  "pending",
  "running",
  "processing",
  "in_progress",
  "started",
  "unknown",
  "partial",
  "failed",
  "error",
  "rejected",
  "canceled",
  "cancelled",
])
function unverifiedOutcome(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false
  }
  const result = value as Record<string, unknown>
  const state = result.status ?? result.state
  return (
    result.success === false ||
    result.queued === true ||
    result.accepted === true ||
    (result.jobId !== undefined && state === undefined) ||
    (typeof state === "string" && unresolvedStates.has(state.toLowerCase())) ||
    (Array.isArray(result.failed) && result.failed.length > 0) ||
    (typeof result.failed === "number" && result.failed > 0)
  )
}

function publicWriteOutcome(text: string | undefined) {
  if (!text || text.length > 96_000) {
    return { status: "unknown" as const }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    const value =
      parsed && typeof parsed === "object" && "data" in parsed
        ? parsed.data
        : parsed
    const summary = publicOutcome.safeParse(value).data
    const unverified =
      unverifiedOutcome(parsed) ||
      unverifiedOutcome(value) ||
      (Array.isArray(value) && value.some(unverifiedOutcome))
    return {
      status: unverified ? ("unknown" as const) : ("succeeded" as const),
      result: summary,
    }
  } catch {
    return { status: "unknown" as const }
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
  expectedTag?: z.infer<typeof verifiedTag>,
) {
  const client = await connectWorkspaceMcp(endpoint, workspaceId, token)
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
    const readJson = async (name: string, input: Record<string, unknown>) => {
      try {
        const reply = mcpReply.parse(
          await call({ name, arguments: input }, options),
        )
        if (!reply.isError) {
          return JSON.parse(reply.content[0].text ?? "") as unknown
        }
      } catch {
        // A failed read cannot authorize the pending write or verify its effect.
      }
      return
    }
    if (expectedTag) {
      const attachment = tagAttachment.safeParse(args)
      if (
        tool !== "contacts_add_tags" ||
        !attachment.success ||
        attachment.data.tagIds[0] !== expectedTag.id
      ) {
        return { status: "failed" as const }
      }
      const tag = verifiedTag.safeParse(
        await readJson("tags_get", { idOrName: expectedTag.id }),
      )
      if (
        !tag.success ||
        tag.data.id !== expectedTag.id ||
        tag.data.name !== expectedTag.name
      ) {
        return { status: "failed" as const }
      }
    }
    const read = {
      contacts_add_tags: [
        "contacts_list_tags",
        { identifier: args.identifier },
      ],
      tags_update: ["tags_get", { idOrName: args.id }],
      working_hours_update: ["working_hours_get", { id: args.id }],
      workspace_settings_update: ["workspace_settings_get", {}],
    } as const
    if (Object.hasOwn(read, tool)) {
      const [name, input] = read[tool as keyof typeof read]
      const current = await readJson(name, input)
      if (
        expectedState === undefined ||
        current === undefined ||
        canonicalJson(current) !== canonicalJson(expectedState)
      ) {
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
    if (tool === "tags_create") {
      const tag = verifiedTag.safeParse(
        JSON.parse(reply.data.content[0].text ?? "null"),
      )
      return tag.success && tag.data.name === args.name
        ? { status: "succeeded" as const, result: tag.data }
        : { status: "unknown" as const }
    }
    if (tool === "contacts_add_tags") {
      const { identifier, tagIds } = tagAttachment.parse(args)
      const attached = contactTags.safeParse(
        await readJson("contacts_list_tags", { identifier }),
      )
      return attached.success &&
        attached.data.data.some(
          (tag) =>
            tag.id === tagIds[0] &&
            (!expectedTag || tag.name === expectedTag.name),
        )
        ? { status: "succeeded" as const, result: { identifier, tagIds } }
        : { status: "unknown" as const }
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
    if (isCatalogOperation(tool)) {
      return publicWriteOutcome(reply.data.content[0].text)
    }
    return {
      status: "succeeded" as const,
      result: reply.data.content[0].text?.slice(0, 4096),
    }
  } finally {
    await client.close().catch(() => undefined)
  }
}

export function approveWorkspaceMcpWrite(input: Approval, actor: Actor) {
  return runWorkspaceMcpWrite(
    input,
    actor,
    input.decision === "cancel" ? "cancel-write" : "claim-write",
  )
}

const automaticStep = z.strictObject({
  tool: z.literal("execute_write"),
  workspace_id: zodBigintIdAsString(),
  user_id: z.string().min(1).max(128),
  thread_id: z.uuid(),
  turn_id: z.uuid(),
  step_id: z.uuid(),
})

export async function executeAuthorizedWriteCallback(raw: unknown) {
  const payload = automaticStep.safeParse(raw)
  const headers = { "Cache-Control": "no-store" }
  if (!payload.success) {
    return new Response(null, { status: 400, headers })
  }
  const {
    workspace_id: workspaceId,
    user_id: userId,
    thread_id: threadId,
    turn_id: turnId,
    step_id: stepId,
  } = payload.data
  try {
    const outcome = await runWorkspaceMcpWrite(
      { workspaceId, threadId, turnId, stepId },
      { userId, isSupportSession: false },
      "claim-authorized-write",
    )
    return Response.json(outcome, { headers })
  } catch (error) {
    return new Response(null, {
      status: error instanceof ORPCError ? error.status : 502,
      headers,
    })
  }
}

type ClaimOperation = "cancel-write" | "claim-write" | "claim-authorized-write"

async function runWorkspaceMcpWrite(
  input: Approval,
  actor: Actor,
  operation: ClaimOperation,
) {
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
    action: ClaimOperation | "settle-write",
    result?: {
      status: WriteStatus
      result?: unknown
    },
  ) =>
    fetch(new URL(`/workspace/${action}`, runtimeUrl), {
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
  const claim = await post(operation).catch(() => {
    throw new ORPCError("BAD_GATEWAY")
  })
  if (!claim.ok) {
    if (claim.status === 403) {
      throw new ORPCError("FORBIDDEN")
    }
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
    if (!getJavisMcpTool(tool)) {
      // The step is already claimed. Settle it as failed if the public contract cannot be loaded.
      await ensurePublicCatalog().catch(() => undefined)
    }
    const operationId = getJavisMcpMutationOperationId(tool)
    if (mcpUrl && operationId && isJavisMcpMutationInputAllowed(tool, args)) {
      try {
        const agent = await resolveWorkspaceAgent(
          workspaceId,
          proposed.data.agent_id,
        )
        if (
          agent.id !== proposed.data.agent_id ||
          !allowsJavisMcpTool(agent.mcpGroups, tool)
        ) {
          throw new ORPCError("FORBIDDEN")
        }
        let recipientVersion: string | undefined
        if (tool === "messages_create") {
          const pinned = await revalidateWorkspaceSend(
            workspaceId,
            actor,
            agent.id,
            proposed.data.current_state,
            args,
          )
          recipientVersion = pinned.version
        }
        const identity = {
          workspace_id: workspaceId,
          user_id: actor.userId,
          agent_id: agent.id,
          run_id: turnId,
        }
        const url = new URL(mcpUrl)
        url.pathname = `${url.pathname.replace(trailingSlash, "")}/messages`
        if (isCatalogOperation(tool)) {
          const read = await issueJavisMcpToken({ ...identity, access: "read" })
          if (
            !(await currentPublicPreviewMatches(
              url,
              workspaceId,
              read.access_token,
              stepId,
              proposed.data,
            ))
          ) {
            throw new ORPCError("CONFLICT")
          }
        }
        const token = await issueJavisMcpToken({
          ...identity,
          access: "manage",
          mutation: {
            operationId,
            ...(recipientVersion && { recipientVersion }),
            approvalId: stepId,
            inputHash: await fingerprintInput(args),
          },
        })
        status = "unknown"
        const outcome = await callConfirmedTool(
          url,
          token.access_token,
          workspaceId,
          tool,
          args,
          stepId,
          proposed.data.current_state,
          proposed.data.expected_tag,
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
