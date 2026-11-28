import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"

const id = zodBigintAsString()
const usage = z.object({
  used: z.number().int().nonnegative().nullable(),
  limit: z.number().int().positive(),
  windowMs: z.number().int().positive(),
})

export const zaloDashboardInput = z.object({
  afterId: id
    .optional()
    .describe("Pass nextCursor from the previous dashboard page"),
})

export const zaloDashboardResource = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      inboxId: z.string(),
      connectionId: z.string(),
      name: z.string(),
      status: z.string(),
      groupMessagingEnabled: z.boolean(),
      gatewayAvailable: z.boolean(),
      socketOpen: z.boolean().nullable(),
      recentActivityAt: z.string().datetime().nullable(),
      uptime: z.array(
        z.object({
          hours: z.union([z.literal(24), z.literal(168), z.literal(720)]),
          openMs: z.number().int().nonnegative(),
          closedMs: z.number().int().nonnegative(),
          unknownMs: z.number().int().nonnegative(),
        }),
      ),
    }),
  ),
  usage: z.object({
    source: z.literal("chatbotx_bulk_admission"),
    burst: usage,
    daily: usage,
  }),
  through: z.string().datetime(),
  nextCursor: z.string().optional(),
})

export const zaloBulkOperationsInput = z.object({
  accountIds: z
    .array(id)
    .min(1)
    .max(10)
    .describe("Account IDs from zaloAccounts.dashboard"),
  operation: z
    .enum(["reconnect", "syncFriends", "disable"])
    .describe(
      "Reconnect using saved authorization, sync one page of friends, or disable the account",
    ),
  friendCursors: z
    .record(id, z.number().int().min(1).max(9999))
    .optional()
    .describe(
      "For syncFriends, map a selected account ID to the nextCursor from a prior incomplete result",
    ),
  commandId: z
    .string()
    .min(1)
    .max(200)
    .describe("Stable ID for deduplicating this batch for 24 hours"),
})

export const zaloBulkOperationsResource = z.object({
  data: z.array(
    z.object({
      accountId: z.string(),
      status: z.enum([
        "notFound",
        "rateLimited",
        "alreadySubmitted",
        "failed",
        "queued",
        "incomplete",
        "synced",
        "disabled",
        "stopUnconfirmed",
        "requiresReauthorization",
      ]),
      nextCursor: z.number().int().optional(),
    }),
  ),
})

export type ZaloBulkOperations = z.infer<typeof zaloBulkOperationsResource>
export type ZaloDashboard = z.infer<typeof zaloDashboardResource>
