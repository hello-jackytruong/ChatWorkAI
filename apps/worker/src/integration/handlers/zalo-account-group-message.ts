import { automatedResponseService } from "@chatbotx.io/automated-response"
import { aiAgentService } from "@chatbotx.io/business"
import {
  allowsGroupAutomation,
  zaloAccountGroupService,
  zaloAccountService,
} from "@chatbotx.io/business/zalo-account"
import { zaloAccountGroupInboxService } from "@chatbotx.io/business/zalo-account/group-inbox"
import {
  AIJobAction,
  aiAgentQueue,
  type IntegrationJobZaloAccountGroupMessage,
} from "@chatbotx.io/worker-config"

export const receiveZaloAccountGroupMessage = async (
  input: IntegrationJobZaloAccountGroupMessage["data"],
) => {
  await zaloAccountGroupInboxService.receive(
    input,
    async ({ message, conversation, contactInbox }) => {
      if (input.message.unsupported || input.message.isSelf) {
        return
      }
      const audience = await zaloAccountGroupService.createAudience({
        workspaceId: input.workspaceId,
        contactInboxId: contactInbox.id,
        conversationId: conversation.id,
        origin: "automation",
      })
      if (
        audience &&
        audience.accountPolicyEpoch === input.accountPolicyEpoch &&
        audience.groupPolicyEpoch === input.groupPolicyEpoch
      ) {
        const [group, account] = await Promise.all([
          zaloAccountGroupService.get({
            workspaceId: input.workspaceId,
            accountId: input.accountId,
            id: audience.groupId,
          }),
          zaloAccountService.findById({
            workspaceId: input.workspaceId,
            id: input.accountId,
          }),
        ])
        if (
          account &&
          allowsGroupAutomation({
            accountEnabled: account.groupMessagingEnabled,
            accessible: group.accessible,
            receiveEnabled: group.receiveEnabled,
            mode: group.automationMode,
            self: input.message.isSelf,
            accountUid: account.zaloUid,
            mentions: input.message.mentions,
          }) &&
          (await automatedResponseService.replyToGroupMessage({
            conversation,
            contactInbox,
            groupAudience: audience,
            messageId: message.id,
            text: input.message.text ?? "",
            attachmentFileTypes: input.message.attachments.map(
              (attachment) => attachment.kind,
            ),
            triggerType: "zalo_group_message",
            startedByContactMessage: true,
          }))
        ) {
          return
        }
      }
      const text = input.message.text?.trim()
      if (
        message.senderType !== "contact" ||
        message.messageType !== "incoming" ||
        !text
      ) {
        return
      }
      const groupAudience = await zaloAccountGroupService.getAiAudience({
        workspaceId: input.workspaceId,
        accountId: input.accountId,
        contactInboxId: contactInbox.id,
        conversationId: conversation.id,
        providerGroupId: input.message.threadId,
        senderId: input.message.senderId,
        occurredAtMs: input.message.timestampMs,
        self: input.message.isSelf,
        mentions: input.message.mentions,
        text,
      })
      if (
        !groupAudience ||
        groupAudience.accountPolicyEpoch !== input.accountPolicyEpoch ||
        groupAudience.groupPolicyEpoch !== input.groupPolicyEpoch
      ) {
        return
      }
      const agent = await aiAgentService.findForInbox(
        input.workspaceId,
        contactInbox.inboxId,
      )
      if (!agent) {
        return
      }
      await aiAgentQueue.add(
        AIJobAction.processZaloAccountGroupAi,
        {
          type: AIJobAction.processZaloAccountGroupAi,
          data: {
            workspaceId: input.workspaceId,
            messageId: message.id,
            agentId: agent.id,
            groupAudience,
            messageCreatedAt: message.createdAt.toISOString(),
          },
        },
        {
          jobId: `zalo-group-ai-${message.id}`,
          removeOnComplete: { age: 86_400, count: 50_000 },
        },
      )
    },
  )
}
