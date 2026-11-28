import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"

export const ZALO_LIBRARY_SAVE_BATCH_SIZE = 12

const imageTarget = z.object({
  messageId: zodBigintAsString().describe("Message id from messages.list."),
  createdAt: z.coerce.date().describe("Creation timestamp from messages.list."),
  attachmentId: zodBigintAsString().describe(
    "Image attachment id from messages.list.",
  ),
})

export const saveZaloImagesRequest = z.strictObject({
  accountId: zodBigintAsString().describe(
    "Zalo account id from zaloAccounts.list.",
  ),
  conversationId: zodBigintAsString().describe(
    "Conversation id from messages.list.",
  ),
  images: z
    .array(imageTarget)
    .min(1)
    .max(ZALO_LIBRARY_SAVE_BATCH_SIZE)
    .describe(
      "Message and attachment pointers belonging to this conversation.",
    ),
})

export const saveZaloImagesResponse = z.array(
  imageTarget.extend({
    status: z.enum(["saved", "alreadySaved", "failed", "unavailable"]),
    fileId: zodBigintAsString()
      .optional()
      .describe("Media Library file id on success."),
  }),
)
