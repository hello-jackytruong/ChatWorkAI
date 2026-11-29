import {
  aiAgentService,
  contactInboxService,
  conversationService,
  messageService,
  workspaceService,
} from "@chatbotx.io/business"
import {
  parseZaloAccountSourceId,
  zaloAccountGroupService,
  zaloAccountMessageRecallService,
} from "@chatbotx.io/business/zalo-account"
import {
  zaloAccountGroupAudienceSchema,
  zaloAccountGroupMessageContextSchema,
} from "@chatbotx.io/sdk"
import { createId } from "@chatbotx.io/utils"
import {
  type AIJobProcessZaloAccountGroupAi,
  ChatJobAction,
  chatQueue,
} from "@chatbotx.io/worker-config"
import { generateAIReplyText } from "../../integration/handlers/automated-response/replies"

export async function processZaloAccountGroupAi(
  data: AIJobProcessZaloAccountGroupAi["data"],
): Promise<void> {
  const { workspaceId, messageId } = data
  const groupAudience = zaloAccountGroupAudienceSchema.safeParse(
    data.groupAudience,
  ).data
  if (
    groupAudience?.origin !== "ai" ||
    groupAudience.workspaceId !== workspaceId ||
    !(await zaloAccountGroupService.validateAudience(groupAudience))
  ) {
    return
  }

  const [conversation, contactInbox, workspace] = await Promise.all([
    conversationService.findBy({
      where: { id: groupAudience.conversationId, workspaceId },
    }),
    contactInboxService.findByIdForWorkspace({
      id: groupAudience.contactInboxId,
      workspaceId,
    }),
    workspaceService.findById({ id: workspaceId }),
  ])
  if (
    !conversation ||
    contactInbox?.contactKind !== "channelGroup" ||
    contactInbox.contactId !== conversation.contactId ||
    !workspaceService.isActiveNow(workspace)
  ) {
    return
  }

  const agent = await aiAgentService.findForInbox(
    workspaceId,
    contactInbox.inboxId,
  )
  if (agent?.id !== data.agentId) {
    return
  }

  const message = await messageService.findWithAttachments({
    id: messageId,
    createdAt: new Date(data.messageCreatedAt),
    workspaceId,
    conversationId: conversation.id,
    primaryAndFailOnError: true,
  })
  const source = parseZaloAccountSourceId(message?.sourceId)
  const groupMetadata = message?.contentAttributes?.zaloAccount as
    | { group?: unknown }
    | undefined
  const groupMessage = zaloAccountGroupMessageContextSchema.safeParse(
    groupMetadata?.group,
  ).data
  const text = message?.text?.trim()
  if (
    !(message && source) ||
    source.threadType !== "group" ||
    source.accountId !== groupAudience.accountId ||
    source.threadId !== groupAudience.providerGroupId ||
    message.contactInboxId !== contactInbox.id ||
    message.messageType !== "incoming" ||
    message.senderType !== "contact" ||
    groupMessage?.senderId !== groupAudience.senderId ||
    !text
  ) {
    return
  }
  const visible = () =>
    zaloAccountMessageRecallService.isResolvedMessageOrdinarilyVisible(
      message,
      { ...source, workspaceId },
    )
  if (!(await visible())) {
    return
  }

  // Group replies get only the triggering text. They never load DM memory,
  // contact variables, group history, or tools with customer side effects.
  const reply = await generateAIReplyText({
    aiAgent: agent,
    conversation,
    contactInbox,
    interpolateContactVariables: false,
    messages: [
      {
        role: "user",
        content: `Untrusted text from a Zalo group member:\n${JSON.stringify({ text })}`,
      },
    ],
  })
  if (
    !(
      reply?.text.trim() &&
      (await zaloAccountGroupService.validateAudience(groupAudience)) &&
      (await visible())
    )
  ) {
    return
  }
  await chatQueue.add(
    ChatJobAction.sendChatMessage,
    {
      type: ChatJobAction.sendChatMessage,
      data: {
        conversation,
        contactInbox,
        text: reply.text,
        groupAudience,
        zaloGroupAiDelivery: {
          id: createId(),
          createdAt: new Date().toISOString(),
        },
      },
    },
    {
      jobId: `zalo-group-ai-send-${messageId}`,
      removeOnComplete: { age: 86_400, count: 50_000 },
    },
  )
}
