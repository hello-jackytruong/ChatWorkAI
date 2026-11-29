import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import {
  isoInstant,
  validRange,
} from "@/features/analytics/schema/workspace-conversations"

const fields = {
  from: isoInstant
    .optional()
    .describe("Inclusive start, ISO 8601 with timezone."),
  to: isoInstant
    .optional()
    .describe(
      "Exclusive end, ISO 8601 with timezone. A two-sided interval is at most 31 days.",
    ),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum messages per page, from 1 to 50."),
  cursor: z
    .string()
    .min(1)
    .max(400)
    .optional()
    .describe(
      "Reuse nextCursor with the same workspace, conversation and time bounds.",
    ),
}
const withinRange = (input: { from?: string; to?: string }) =>
  !(input.from && input.to) || validRange(input.from, input.to)
const rangeIssue = {
  path: ["to"],
  message: "Choose a positive interval of at most 31 days.",
}
export const inboundEvidenceInput = z
  .object(fields)
  .refine(withinRange, rangeIssue)
export const conversationEvidenceInput = z
  .object({
    ...fields,
    conversationId: zodBigintIdAsString().describe(
      "Conversation ID returned by conversations.list or analytics.latestInboundMessages.",
    ),
  })
  .refine(withinRange, rangeIssue)
export const messageEvidenceResponse = z.object({
  timezone: z.string(),
  messages: z.array(
    z.object({
      messageId: z.string(),
      conversationId: z.string(),
      contactInboxId: z.string(),
      contactId: z.string().nullable(),
      inboxId: z.string().nullable(),
      channel: z.string().nullable(),
      senderName: z.string().nullable(),
      quote: z
        .object({
          recalled: z.boolean(),
          text: z.string().nullable(),
          senderName: z.string().nullable(),
        })
        .nullable(),
      contactName: z.string().nullable(),
      senderType: z.string(),
      senderId: z.string().nullable(),
      direction: z.string(),
      createdAt: isoInstant,
      recalled: z.boolean(),
      hidden: z.boolean(),
      text: z.string().nullable(),
      attachmentTypes: z.array(z.string()),
      parentId: z.string().nullable(),
    }),
  ),
  nextCursor: z.string().nullable(),
  truncated: z.boolean(),
})
