import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"

export const zaloProxyScope = z.object({
  accountId: zodBigintAsString().describe(
    "Zalo account ID from zaloAccounts.dashboard",
  ),
})

export const zaloProxyInput = z.object({
  proxyUrl: z
    .string()
    .min(1)
    .max(2048)
    .nullable()
    .describe(
      "A public HTTP(S) CONNECT proxy URL with optional credentials. Pass null to clear it.",
    ),
})

export const zaloProxyResource = z.object({
  configured: z.boolean(),
  origin: z.string().optional(),
})
