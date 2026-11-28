import {
  zaloAccountGroupReadService,
  zaloAccountGroupService,
} from "@chatbotx.io/business/zalo-account"
import {
  zaloAccountGroupMembersResultSchema,
  zaloAccountGroupRosterSchema,
} from "@chatbotx.io/sdk"
import { mcpSpec } from "@/lib/orpc/mcp-annotations"
import { possibleErrorsOnFindingResource } from "@/lib/orpc/orpc-error-helper"
import {
  assertConversationAccessForCaller,
  conversationScopeForCaller,
} from "@/lib/public-api/member-scope"
import { workspaceTokenAuthAPIForScope } from "@/orpc"
import {
  zaloAccountGroupInboxMembersInput,
  zaloAccountGroupInboxPinnedMessagesInput,
  zaloAccountGroupInboxPinnedMessagesOutput,
  zaloAccountGroupMembersInput,
  zaloAccountGroupSenderIdentitiesInput,
  zaloAccountGroupSenderIdentitiesOutput,
} from "../schema/group-members"

export const zaloAccountGroupMemberOperations = {
  resolveGroupSenderIdentities: workspaceTokenAuthAPIForScope("inbox")
    .route({
      method: "POST",
      path: "/v1/zalo-accounts/{accountId}/groups/{groupId}/inbox-senders",
      summary: "Resolve visible Zalo group sender identities",
      spec: mcpSpec({ hitlPolicy: "none", readOnlyHint: true }),
      description:
        "Returns only names and avatars for senders verified against accessible messages in the selected Inbox conversation. A batch can contain up to 20 message references.",
      tags: ["Zalo Accounts"],
    })
    .input(
      zaloAccountGroupSenderIdentitiesInput.extend({
        accountId: zaloAccountGroupMembersInput.shape.accountId,
      }),
    )
    .output(zaloAccountGroupSenderIdentitiesOutput)
    .errors(possibleErrorsOnFindingResource)
    .handler(async ({ context, input }) =>
      zaloAccountGroupReadService.senderIdentities({
        ...input,
        workspaceId: context.workspace.id,
        memberScope: await conversationScopeForCaller(context),
      }),
    ),
  listInboxGroupPinnedMessages: workspaceTokenAuthAPIForScope("inbox")
    .route({
      method: "GET",
      path: "/v1/zalo-accounts/{accountId}/groups/{groupId}/pinned-messages",
      summary: "List pinned Zalo group Inbox messages",
      description:
        "Reads one bounded provider board page and returns only pinned messages available in the selected Inbox conversation. A partial result can omit unavailable messages or pins beyond the page.",
      tags: ["Zalo Accounts"],
    })
    .input(
      zaloAccountGroupInboxPinnedMessagesInput.extend({
        accountId: zaloAccountGroupMembersInput.shape.accountId,
      }),
    )
    .output(zaloAccountGroupInboxPinnedMessagesOutput)
    .errors(possibleErrorsOnFindingResource)
    .handler(async ({ context, input }) =>
      zaloAccountGroupReadService.inboxPinnedMessages({
        ...input,
        workspaceId: context.workspace.id,
        memberScope: await conversationScopeForCaller(context),
      }),
    ),
  listGroupInboxMembers: workspaceTokenAuthAPIForScope("inbox")
    .route({
      method: "GET",
      path: "/v1/zalo-accounts/{accountId}/groups/{groupId}/inbox-roster",
      summary: "List Zalo group Inbox roster",
      description:
        "Read one page of members in the selected Inbox conversation, even when sending is disabled. Provider visibility rules apply. Continue with the returned nextCursor. If the roster changes, omit the cursor to restart.",
      tags: ["Zalo Accounts"],
    })
    .input(
      zaloAccountGroupInboxMembersInput.extend({
        accountId: zaloAccountGroupMembersInput.shape.accountId,
      }),
    )
    .output(zaloAccountGroupRosterSchema)
    .errors(possibleErrorsOnFindingResource)
    .handler(async ({ context, input }) =>
      zaloAccountGroupReadService.inboxMembers({
        ...input,
        workspaceId: context.workspace.id,
        memberScope: await conversationScopeForCaller(context),
      }),
    ),
  listGroupMembers: workspaceTokenAuthAPIForScope("inbox")
    .route({
      method: "GET",
      path: "/v1/zalo-accounts/{accountId}/groups/{groupId}/members",
      summary: "List mentionable Zalo group members",
      description:
        "Returns provider UIDs and available display names from the selected group's authorized Inbox. The provider can give an incomplete group member result. Use the returned UIDs when composing group mentions.",
      tags: ["Zalo Accounts"],
    })
    .input(zaloAccountGroupMembersInput)
    .output(zaloAccountGroupMembersResultSchema)
    .errors(possibleErrorsOnFindingResource)
    .handler(async ({ context, input }) => {
      await assertConversationAccessForCaller(context, input.conversationId)
      return await zaloAccountGroupService.listMembers({
        ...input,
        workspaceId: context.workspace.id,
      })
    }),
}
