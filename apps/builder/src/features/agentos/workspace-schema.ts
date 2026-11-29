import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"

const scope = z.object({ workspaceId: zodBigintIdAsString() })
const thread = scope.extend({ threadId: z.uuid() })

export const workspaceAssistantInput = z.discriminatedUnion("action", [
  scope.extend({ action: z.literal("list") }),
  thread.extend({ action: z.literal("history") }),
  thread.extend({
    action: z.literal("chat"),
    requestId: z.uuid(),
    agentId: zodBigintIdAsString().optional(),
    message: z.string().trim().min(1).max(4000),
  }),
])

export const workspaceMcpApprovalInput = thread.extend({
  turnId: z.uuid(),
  stepId: z.uuid(),
})

const workspaceStep = z.object({
  id: z.uuid().optional(),
  tool: z.string().max(100),
  status: z.string().max(40),
  result: z.unknown().optional(),
})

const turn = z.object({
  id: z.uuid(),
  request: z.string().max(4000),
  status: z.enum(["thinking", "answered", "failed"]),
  text: z.string().max(32_000),
  agent_id: zodBigintIdAsString().nullish(),
  agent_name: z.string().max(256).nullish(),
  model_id: z.string().max(128).nullish(),
  agentos_run_id: z.string().max(128).nullish(),
  steps: z.array(workspaceStep).max(20).optional(),
})

export const workspaceAssistantView = z.object({
  agents: z
    .array(
      z.object({
        id: zodBigintIdAsString(),
        name: z.string(),
        javisModel: z.string().nullable(),
      }),
    )
    .optional(),
  defaultAgentId: zodBigintIdAsString().nullish(),
  threads: z
    .array(z.object({ id: z.uuid(), title: z.string().max(256) }))
    .max(100)
    .optional(),
  turns: z.array(turn).max(100).optional(),
})

export type WorkspaceAssistantInput = z.infer<typeof workspaceAssistantInput>
