import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"

export const pilotTarget = z.object({
  workspaceId: zodBigintAsString(),
  conversationId: zodBigintAsString(),
  contactInboxId: zodBigintAsString(),
  agentId: zodBigintAsString(),
})
const decision = pilotTarget.extend({ runId: z.uuid() })
export const pilotInput = z.discriminatedUnion("action", [
  pilotTarget.extend({
    action: z.literal("chat"),
    message: z.string().trim().min(1).max(4000),
  }),
  pilotTarget.extend({
    action: z.literal("status"),
    runId: z.uuid().optional(),
  }),
  decision.extend({ action: z.literal("approve") }),
  decision.extend({ action: z.literal("reject") }),
])
const runStatus = z.enum([
  "empty",
  "thinking",
  "answered",
  "pending",
  "dispatch",
  "dispatching",
  "queued",
  "applied",
  "unknown",
  "rejected",
  "failed",
])
export const runtimeState = z
  .object({
    run_id: z.uuid().nullable(),
    agentos_run_id: z.string().max(128).nullish(),
    status: runStatus,
    recent_runs: z
      .array(
        z.object({
          run_id: z.uuid(),
          request: z.string().max(256),
          status: runStatus,
        }),
      )
      .max(20)
      .optional(),
    text: z.string().max(16_384),
    draft: z.string().min(1).max(1000).nullish(),
    receipt: z.string().max(250).nullish(),
    source_ids: z.array(z.string().max(96)).max(20).optional(),
  })
  .refine((state) => (state.status === "empty") === (state.run_id === null), {
    path: ["run_id"],
    message: "A job ID is required for a nonempty result",
  })
  .refine(
    (state) =>
      !["queued", "applied"].includes(state.status) ||
      Boolean(state.receipt?.trim()),
    {
      path: ["receipt"],
      message: "Channel evidence is required for this outcome",
    },
  )
  .refine(
    (state) =>
      !["pending", "dispatch"].includes(state.status) ||
      Boolean(state.draft?.trim()),
    {
      path: ["draft"],
      message: "Approval requires nonempty draft text",
    },
  )
export const pilotView = runtimeState.safeExtend({
  introduction: z.string().max(1000).optional(),
  can_approve: z.boolean().optional(),
})
export const pilotSourceInput = pilotTarget.extend({
  messageId: zodBigintAsString(),
  createdAt: z.iso.datetime(),
})
export type PilotInput = z.infer<typeof pilotInput>
export type PilotState = z.infer<typeof runtimeState>
