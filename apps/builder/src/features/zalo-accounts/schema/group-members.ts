import {
  zaloAccountGroupMembersQuerySchema,
  zaloAccountProfileSchema,
} from "@chatbotx.io/sdk"
import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import { groupAdministrationMembersInput } from "./group-administration"

export const zaloAccountGroupInboxMembersInput =
  groupAdministrationMembersInput.extend({
    conversationId: zodBigintAsString().describe(
      "Conversation ID for this group's Inbox from conversations.list",
    ),
  })

export const zaloAccountGroupMembersInput =
  zaloAccountGroupMembersQuerySchema.extend({
    query: zaloAccountGroupMembersQuerySchema.shape.query.describe(
      "Optional name or UID prefix for the selected group's members",
    ),
    limit: zaloAccountGroupMembersQuerySchema.shape.limit.describe(
      "Maximum members to return in a single lookup",
    ),
    accountId: zodBigintAsString().describe(
      "Connected account ID from zaloAccounts.list",
    ),
    groupId: zodBigintAsString().describe(
      "Group ID from zaloAccounts.listGroups for that account",
    ),
    conversationId: zodBigintAsString().describe(
      "Conversation ID for this group's Inbox from conversations.list",
    ),
  })

export const zaloAccountGroupInboxPinnedMessagesInput =
  zaloAccountGroupInboxMembersInput.pick({
    groupId: true,
    conversationId: true,
  })

export const zaloAccountGroupInboxPinnedMessagesOutput = z.strictObject({
  items: z
    .array(
      z.strictObject({
        messageId: zodBigintAsString(),
        messageCreatedAt: z.iso.datetime(),
        preview: z.string().max(200).nullable(),
      }),
    )
    .max(20),
  partial: z.boolean(),
})

const groupSenderIdentity = z.strictObject({
  uid: zaloAccountProfileSchema.shape.uid,
  name: z.string().optional(),
  avatarUrl: z.string().optional(),
})

export const zaloAccountGroupSenderIdentitiesInput =
  zaloAccountGroupInboxPinnedMessagesInput.extend({
    senders: z
      .array(
        groupSenderIdentity.pick({ uid: true }).extend({
          messageId: zodBigintAsString().describe(
            "Message ID from messages.list",
          ),
          createdAt: z.iso
            .datetime()
            .describe("Creation timestamp from messages.list"),
        }),
      )
      .min(1)
      .max(20)
      .describe("Visible incoming message references with their sender UIDs"),
  })

export const zaloAccountGroupSenderIdentitiesOutput = z
  .array(groupSenderIdentity)
  .max(20)

export type ZaloGroupIdentity = z.infer<typeof groupSenderIdentity>
export type ZaloGroupSenderRef = z.infer<
  typeof zaloAccountGroupSenderIdentitiesInput
>["senders"][number]
