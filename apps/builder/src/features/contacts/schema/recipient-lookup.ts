import { z } from "zod"

const keyword = z.string().trim().min(1).max(120)
const perPage = z.coerce.number().int().min(1).max(20)

export const recipientLookupInput = z.strictObject({
  view: z.literal("recipients"),
  keyword,
  perPage,
  withCount: z.literal(false),
})

export const recipientLookupResponse = z.object({
  view: z.literal("recipients"),
  data: z.array(
    z.object({
      id: z.string(),
      fullName: z.string().nullable(),
      conversation: z.object({ id: z.string() }).nullable(),
      contactInboxes: z.array(
        z.object({
          id: z.string(),
          inboxId: z.string(),
          channel: z.string(),
          inbox: z.object({ name: z.string() }),
        }),
      ),
    }),
  ),
})
