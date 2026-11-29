import {
  contactService,
  conversationService,
  UNSCOPED,
} from "@chatbotx.io/business"
import { notFoundException } from "@chatbotx.io/business/errors"
import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import {
  isoInstant,
  validRange,
} from "@/features/analytics/schema/workspace-conversations"
import { readMessageEvidence } from "@/features/messages/queries/message-evidence"
import {
  contactScopeForCaller,
  type MemberScopeContext,
} from "@/lib/public-api/member-scope"

const dateFilteredMessageInput = z
  .strictObject({
    contact_id: zodBigintIdAsString(),
    from: isoInstant.optional(),
    to: isoInstant.optional(),
    cursor: z.string().min(1).max(400).optional(),
    limit: z.int().min(1).max(50).default(20),
  })
  .refine(
    ({ from, to }) => {
      if (from && to) {
        return validRange(from, to)
      }
      return Boolean(from || to)
    },
    { path: ["to"] },
  )

const toolScope = z.strictObject({
  workspace_id: zodBigintIdAsString(),
  user_id: z.string().min(1).max(128),
  agent_id: zodBigintIdAsString(),
  run_id: z.uuid(),
})
export const workspaceToolRequest = z.discriminatedUnion("tool", [
  toolScope.extend({
    tool: z.literal("list_contact_messages"),
    arguments: dateFilteredMessageInput,
  }),
  toolScope.extend({
    tool: z.literal("prepare_tag_contact"),
    arguments: z.strictObject({ contactId: zodBigintIdAsString() }),
  }),
])

export async function prepareTagContact(
  context: MemberScopeContext,
  id: string,
) {
  const scope = await contactScopeForCaller(context)
  const contact = await contactService.findByIdOrFail({
    workspaceId: context.workspace.id,
    id,
    accessScope: scope === UNSCOPED ? undefined : scope,
  })
  return {
    contactId: contact.id,
    contactName: (contact.fullName || contact.id).slice(0, 256),
  }
}

export async function readWorkspaceContactMessages(
  workspaceId: string,
  args: z.infer<typeof dateFilteredMessageInput>,
  assertAccess: (conversationId: string) => Promise<unknown>,
) {
  const conversation = await conversationService.findDMByContact({
    workspaceId,
    contactId: args.contact_id,
  })
  if (!conversation) {
    throw notFoundException("Contact conversation not found")
  }
  await assertAccess(conversation.id)
  const page = await readMessageEvidence({
    workspaceId,
    conversationId: conversation.id,
    from: args.from,
    to: args.to,
    limit: args.limit,
    cursor: args.cursor,
  })
  return {
    ...page,
    conversationId: conversation.id,
    messages: page.messages.map((message) => ({
      ...message,
      id: message.messageId,
    })),
  }
}
