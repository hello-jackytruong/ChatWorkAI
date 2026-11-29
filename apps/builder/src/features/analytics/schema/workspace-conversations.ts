import { z } from "zod"

export const isoInstant = z.iso.datetime({ offset: true })
const thirtyOneDays = 31 * 86_400_000

export function validRange(from: string, to: string) {
  const duration = Date.parse(to) - Date.parse(from)
  return duration > 0 && duration <= thirtyOneDays
}

const fromInstant = isoInstant.describe(
  "Inclusive reporting start as an ISO 8601 date and time with timezone.",
)
const toInstant = isoInstant.describe(
  "Exclusive reporting end as an ISO 8601 date and time with timezone.",
)

export const inboundRangeInput = z
  .strictObject({ from: fromInstant, to: toInstant })
  .refine(
    ({ from, to }) => validRange(from, to),
    "Choose an interval of at most 31 days.",
  )

const pageSize = z
  .int()
  .min(1)
  .max(50)
  .default(20)
  .describe("Maximum open conversations to return, oldest waiting first.")

export const waitingConversationsInput = z
  .strictObject({
    from: fromInstant
      .optional()
      .describe(
        "Inclusive start of the optional inbound cohort interval. Supply together with to.",
      ),
    to: toInstant
      .optional()
      .describe(
        "Exclusive end of the optional inbound cohort interval. Supply together with from.",
      ),
    limit: pageSize,
  })
  .refine(
    ({ from, to }) => (from && to ? validRange(from, to) : !(from || to)),
    "Supply both dates for an interval of at most 31 days.",
  )

export function inboundRange(input: { from: string; to: string }) {
  return { from: new Date(input.from), to: new Date(input.to) }
}
