import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"

const runId = z.uuid().describe("Stable identifier for the group scan")
export const groupScanStart = z.strictObject({
  runId,
  groupId: zodBigintAsString().describe(
    "Group returned by the Zalo Account group list",
  ),
})
export const groupScanRead = z.strictObject({
  offset: z
    .number()
    .int()
    .min(0)
    .max(2000)
    .optional()
    .describe("First candidate index to return"),
})
export const groupScanControl = z.strictObject({
  runId,
  action: z
    .enum(["cancel", "resume"])
    .describe("Cancel or resume the selected scan"),
})
export const groupScanResult = z.strictObject({
  runId: z.string(),
  groupId: z.string(),
  status: z.enum(["running", "complete", "partial", "cancelled", "failed"]),
  pages: z.number(),
  count: z.number(),
  updatedAt: z.string(),
  candidates: z.array(
    z.strictObject({ uid: z.string(), name: z.string().optional() }),
  ),
  nextOffset: z.number().optional(),
})
