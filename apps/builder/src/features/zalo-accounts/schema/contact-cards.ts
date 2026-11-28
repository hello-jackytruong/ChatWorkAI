import { zaloAccountProfileSchema } from "@chatbotx.io/sdk"
import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"

export const zaloAccountCardContactsInput = z.strictObject({
  query: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe("Search by contact name"),
  cursor: zodBigintAsString()
    .optional()
    .describe("Cursor from the previous page"),
})

export const zaloAccountCardContactsOutput = z.strictObject({
  contacts: z.array(
    z.strictObject({
      uid: zaloAccountProfileSchema.shape.uid,
      name: z.string().nullable(),
      avatarUrl: z.string().nullable(),
    }),
  ),
  nextCursor: zodBigintAsString().optional(),
})
