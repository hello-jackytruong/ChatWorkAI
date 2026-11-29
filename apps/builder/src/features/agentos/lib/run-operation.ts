import { zaloAccountService } from "@chatbotx.io/business/zalo-account"
import { zaloAccountCanonicalSendService } from "@chatbotx.io/business/zalo-account/canonical-send"
import { projectZaloAccountRetainedMessage } from "@chatbotx.io/business/zalo-account/message-projection"
import type { ContactInboxModel } from "@chatbotx.io/database/types"
import { sha256Hex } from "@chatbotx.io/utils/crypto"
import { ORPCError } from "@orpc/server"
import { findMessage, listMessages } from "@/features/messages/queries"
import type { PilotInput, PilotState } from "../schema"
import { type Actor, authorize, type Target } from "./access"
import {
  canPilotAgentSend,
  getPilotAgent,
  pilotModel,
  requireWorkspaceOpenAIKey,
} from "./model"
import { pilotRequest } from "./runtime"

export async function readPilotSource(
  input: Target & { messageId: string; createdAt: string },
  actor: Actor,
) {
  await authorize(input, actor)
  const message = projectZaloAccountRetainedMessage(
    await findMessage({
      workspaceId: input.workspaceId,
      id: input.messageId,
      createdAt: new Date(input.createdAt),
    }),
  )
  if (
    message.conversationId !== input.conversationId ||
    message.contactInboxId !== input.contactInboxId ||
    message.deletedAt ||
    message.messageType === "activity" ||
    !message.text
  ) {
    throw new ORPCError("NOT_FOUND")
  }
  return {
    id: message.id,
    text: message.text,
    createdAt: message.createdAt.toISOString(),
  }
}

type Delivery = {
  outcome: "queued" | "unknown" | "applied" | "failed"
  receipt?: string
}

function confirmedEvidence(result: {
  messageIds: string[]
  delivery?: string
  remainingUnknown?: boolean
}): Delivery {
  if (result.remainingUnknown || result.delivery === "partial") {
    return { outcome: "unknown" }
  }
  const receipt = result.messageIds[0]
  if (receipt) {
    return { outcome: "applied", receipt: receipt.slice(0, 200) }
  }
  if (result.delivery === "accepted_without_id") {
    return { outcome: "applied", receipt: "accepted_without_id" }
  }
  return { outcome: "unknown" }
}

type SendTarget = {
  workspaceId: string
  accountId: string
  contactInboxId: string
  commandId: string
}

async function recipientBinding(
  workspaceId: string,
  conversationId: string,
  inbox: ContactInboxModel,
) {
  const account =
    inbox.channel === "zaloAccount"
      ? await zaloAccountService.findByInboxId({
          workspaceId,
          inboxId: inbox.inboxId,
        })
      : null
  // A reconnect or identity correction can change the real recipient while
  // retaining the ContactInbox primary key. Pin that binding when drafting.
  const version = await sha256Hex(
    JSON.stringify([
      workspaceId,
      conversationId,
      inbox.id,
      inbox.contactId,
      inbox.inboxId,
      inbox.channel,
      inbox.sourceId,
      account?.id ?? null,
    ]),
  )
  return { accountId: account?.id, version }
}

async function inspect(target: SendTarget): Promise<Delivery | undefined> {
  try {
    const record = await zaloAccountCanonicalSendService.getOutcome(target)
    if (record.status === "applied") {
      return confirmedEvidence(record)
    }
    if (record.status === "failed") {
      return { outcome: "failed" }
    }
    if (record.status === "unknown") {
      return { outcome: "unknown" }
    }
    if (record.status === "pending" && record.messageId) {
      return { outcome: "queued", receipt: record.messageId }
    }
  } catch {
    // A missing attempt or unavailable gateway cannot prove that a send failed.
  }
}

export async function runPilotOperation(
  input: PilotInput,
  actor: Actor,
): Promise<PilotState & { introduction?: string; can_approve?: boolean }> {
  const { workspaceId, conversationId, contactInboxId, agentId } = input
  const inbox = await authorize(input, actor, input.action === "chat")
  const identity = {
    workspace_id: workspaceId,
    user_id: actor.userId,
    conversation_id: conversationId,
    contact_inbox_id: contactInboxId,
    agent_id: agentId,
  }

  if (input.action === "chat") {
    const agent = await getPilotAgent(workspaceId, agentId)
    const modelId = pilotModel(agent.models)
    await requireWorkspaceOpenAIKey(workspaceId)
    const { data } = await listMessages({
      workspaceId,
      conversationId,
      contactInboxId,
      perPage: 20,
    })
    const sources = data
      .filter(
        (row) =>
          row.contactInboxId === contactInboxId &&
          row.conversationId === conversationId &&
          !row.deletedAt &&
          row.messageType !== "activity" &&
          row.text,
      )
      .map((row) => ({
        id: `${row.id}@${row.createdAt.toISOString()}`,
        text: (row.text ?? "").slice(0, 1000),
      }))
    const binding = await recipientBinding(workspaceId, conversationId, inbox)
    const result = await pilotRequest("chat", {
      ...identity,
      target_version: binding.version,
      can_propose:
        agent.javisCanSend === true &&
        inbox.channel === "zaloAccount" &&
        Boolean(binding.accountId),
      message: input.message,
      agent_prompt: agent.prompt ?? undefined,
      model_id: modelId,
      introduction: agent.introduction || undefined,
      sources,
    })
    await authorize(input, actor)
    return result
  }
  const payload = { ...identity, run_id: input.runId }
  if (input.action === "reject") {
    return pilotRequest("reject", payload)
  }

  async function channelTarget(runId: string) {
    if (inbox.channel !== "zaloAccount") {
      throw new ORPCError("FORBIDDEN")
    }
    const binding = await recipientBinding(workspaceId, conversationId, inbox)
    if (!binding.accountId) {
      throw new ORPCError("NOT_FOUND")
    }
    return {
      version: binding.version,
      target: {
        workspaceId,
        accountId: binding.accountId,
        contactInboxId,
        commandId: `agentos-${runId}`,
      },
    }
  }

  if (input.action === "status") {
    const state = await pilotRequest("status", payload)
    if (state.status === "pending") {
      return {
        ...state,
        can_approve:
          inbox.channel === "zaloAccount" &&
          (await canPilotAgentSend(workspaceId, agentId)),
      }
    }
    if (state.status === "empty") {
      const agent = await getPilotAgent(workspaceId, agentId)
      return { ...state, introduction: agent.introduction || undefined }
    }
    if (
      !(
        state.run_id &&
        ["queued", "unknown", "dispatching"].includes(state.status)
      ) ||
      inbox.channel !== "zaloAccount"
    ) {
      return state
    }
    const binding = await channelTarget(state.run_id)
    const evidence = await inspect(binding.target)
    if (
      !evidence ||
      (evidence.outcome === state.status &&
        (evidence.receipt ?? null) === (state.receipt ?? null))
    ) {
      return state
    }
    await authorize(input, actor)
    const settled = await pilotRequest("settle", {
      ...payload,
      run_id: state.run_id,
      ...evidence,
    })
    return {
      ...settled,
      recent_runs: state.recent_runs?.map((entry) =>
        entry.run_id === settled.run_id
          ? { ...entry, status: settled.status }
          : entry,
      ),
    }
  }
  const { target, version } = await channelTarget(input.runId)
  if (!(await canPilotAgentSend(workspaceId, agentId))) {
    throw new ORPCError("FORBIDDEN")
  }
  const claim = await pilotRequest("claim", {
    ...payload,
    target_version: version,
  })
  if (claim.status !== "dispatch") {
    return claim
  }
  if (!(claim.draft && claim.run_id === input.runId)) {
    throw new ORPCError("BAD_GATEWAY")
  }
  const currentInbox = await authorize(input, actor)
  if (
    currentInbox.inboxId !== inbox.inboxId ||
    currentInbox.sourceId !== inbox.sourceId ||
    currentInbox.channel !== inbox.channel
  ) {
    throw new ORPCError("CONFLICT")
  }
  if (!(await canPilotAgentSend(workspaceId, agentId))) {
    return pilotRequest("settle", {
      ...payload,
      outcome: "failed",
      receipt: "agent_send_disabled",
    })
  }
  let evidence: Delivery
  try {
    evidence = confirmedEvidence(
      await zaloAccountCanonicalSendService.send({
        ...target,
        text: claim.draft,
      }),
    )
  } catch {
    evidence = (await inspect(target)) ?? { outcome: "unknown" }
  }
  await authorize(input, actor)
  return pilotRequest("settle", { ...payload, ...evidence })
}
