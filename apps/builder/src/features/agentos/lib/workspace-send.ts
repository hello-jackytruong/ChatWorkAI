import { contactService, inboxService } from "@chatbotx.io/business"
import { zaloAccountCanonicalSendService } from "@chatbotx.io/business/zalo-account/canonical-send"
import { createId, zodBigintIdAsString } from "@chatbotx.io/utils"
import { ORPCError } from "@orpc/server"
import { z } from "zod"
import { type Actor, authorize } from "./access"
import { confirmedChannelReceipt, recipientBinding } from "./recipient-binding"
import {
  authorizeWorkspaceAssistant,
  resolveWorkspaceAgent,
} from "./workspace-access"

const id = zodBigintIdAsString()
const destination = z.strictObject({
  contactId: id,
  contactInboxId: id,
  conversationId: id,
})
const recipient = destination.extend({
  accountId: id,
  channel: z.literal("zaloAccount"),
  inboxId: id,
  inboxName: z.string().max(256),
  name: z.string().max(256),
  version: z.string().regex(/^[a-f0-9]{64}$/),
})
const messageArgs = z.strictObject({
  conversationId: id,
  inboxId: id,
  clientId: id,
  text: z.string().trim().min(1).max(1000),
})
const scope = z.object({
  workspace_id: id,
  user_id: z.string().min(1).max(128),
  agent_id: id,
  run_id: z.uuid(),
})
const callback = z.discriminatedUnion("tool", [
  scope.extend({
    tool: z.literal("prepare_message"),
    arguments: destination.extend({ text: messageArgs.shape.text }),
  }),
  scope.extend({
    tool: z.literal("inspect_message_delivery"),
    arguments: z.strictObject({ recipient, clientId: id }),
  }),
])

async function resolveRecipient(
  workspaceId: string,
  actor: Actor,
  agentId: string,
  target: z.infer<typeof destination>,
) {
  const inbox = await authorize({ ...target, workspaceId, agentId }, actor)
  if (
    inbox.contactId !== target.contactId ||
    inbox.channel !== "zaloAccount" ||
    !inbox.sourceId
  ) {
    throw new ORPCError("FORBIDDEN")
  }
  const binding = await recipientBinding(
    workspaceId,
    target.conversationId,
    inbox,
  )
  if (!binding.accountId) {
    throw new ORPCError("NOT_FOUND")
  }
  return { inbox, accountId: binding.accountId, version: binding.version }
}

export async function revalidateWorkspaceSend(
  workspaceId: string,
  actor: Actor,
  agentId: string,
  saved: unknown,
  args: unknown,
) {
  const pinned = recipient.parse(saved)
  const input = messageArgs.parse(args)
  if (
    input.conversationId !== pinned.conversationId ||
    input.inboxId !== pinned.inboxId
  ) {
    throw new ORPCError("CONFLICT")
  }
  const live = await resolveRecipient(workspaceId, actor, agentId, pinned)
  if (live.version !== pinned.version || live.accountId !== pinned.accountId) {
    throw new ORPCError("CONFLICT")
  }
  return pinned
}

export async function workspaceSendCallback(raw: unknown) {
  const data = callback.safeParse(raw)
  if (!data.success) {
    return Response.json({ code: "invalid_send_arguments" }, { status: 400 })
  }
  const {
    workspace_id: workspaceId,
    user_id: userId,
    agent_id: agentId,
  } = data.data
  const actor = { userId, isSupportSession: false }
  try {
    await authorizeWorkspaceAssistant(workspaceId, userId)
    if (data.data.tool === "prepare_message") {
      const agent = await resolveWorkspaceAgent(workspaceId, agentId)
      if (agent.id !== agentId || !agent.mcpGroups.includes("send")) {
        throw new ORPCError("FORBIDDEN")
      }
      const { text, ...target } = data.data.arguments
      const { inbox, version, accountId } = await resolveRecipient(
        workspaceId,
        actor,
        agentId,
        target,
      )
      const [contact, channelInbox] = await Promise.all([
        contactService.findByIdOrFail({ workspaceId, id: inbox.contactId }),
        inboxService.findByIdOrFail({ workspaceId, id: inbox.inboxId }),
      ])
      return Response.json(
        {
          result: {
            proposed: {
              text,
              conversationId: target.conversationId,
              inboxId: inbox.inboxId,
              clientId: createId(),
            },
            currentState: {
              ...target,
              inboxId: inbox.inboxId,
              accountId,
              channel: inbox.channel,
              name: (contact.fullName || contact.id).slice(0, 256),
              inboxName: channelInbox.name.slice(0, 256),
              version,
            },
          },
        },
        { headers: { "Cache-Control": "no-store" } },
      )
    }

    const { recipient: pinned, clientId } = data.data.arguments
    const live = await resolveRecipient(workspaceId, actor, agentId, pinned)
    if (
      pinned.version !== live.version ||
      pinned.accountId !== live.accountId
    ) {
      throw new ORPCError("CONFLICT")
    }
    const record = await zaloAccountCanonicalSendService.getOutcome({
      workspaceId,
      accountId: pinned.accountId,
      contactInboxId: pinned.contactInboxId,
      commandId: clientId,
    })
    if (record.commandId !== clientId) {
      return Response.json({
        result: { commandId: clientId, status: "unknown" },
      })
    }
    const result = { commandId: clientId, messageId: record.messageId }
    if (record.status === "applied") {
      const receipt = confirmedChannelReceipt(record)
      return Response.json({
        result: {
          ...result,
          status: receipt ? "succeeded" : "unknown",
          receipt,
        },
      })
    }
    const status = record.status === "pending" ? "queued" : record.status
    return Response.json({ result: { ...result, status } })
  } catch {
    // Recipient lookup failures must not disclose another member's customers.
    return Response.json({ code: "send_target_unavailable" }, { status: 404 })
  }
}
