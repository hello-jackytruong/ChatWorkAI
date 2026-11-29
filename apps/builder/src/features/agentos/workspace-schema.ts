import { javisMcpGroup } from "@chatbotx.io/database/partials"
import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"

const executionMode = z.enum(["safe", "full"])
export type ExecutionMode = z.infer<typeof executionMode>

const scope = z.object({ workspaceId: zodBigintIdAsString() })
const thread = scope.extend({ threadId: z.uuid() })
// AgentOS counts Unicode code points, including emoji, toward the 320-character limit.
const memoryValue = z
  .string()
  .trim()
  .min(1)
  .refine((text) => Array.from(text).length <= 320)

export const workspaceAssistantInput = z.discriminatedUnion("action", [
  scope.extend({ action: z.literal("list") }),
  scope.extend({ action: z.literal("memory") }),
  scope.extend({
    action: z.literal("edit-memory"),
    memoryId: z.uuid(),
    value: memoryValue,
  }),
  scope.extend({ action: z.literal("forget-memory"), memoryId: z.uuid() }),
  thread.extend({
    action: z.literal("history"),
    sourceTurnId: z.uuid().optional(),
  }),
  thread.extend({
    action: z.literal("chat"),
    executionMode: executionMode.optional(),
    requestId: z.uuid(),
    agentId: zodBigintIdAsString().optional(),
    message: z.string().trim().min(1).max(4000),
  }),
])

export const workspaceMcpApprovalInput = thread.extend({
  decision: z.enum(["approve", "cancel"]).optional(),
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
  execution_mode: executionMode.optional(),
  status: z.enum(["thinking", "answered", "failed"]),
  text: z.string().max(32_000),
  memory_status: z.enum(["saved", "too_long", "full"]).optional(),
  agent_id: zodBigintIdAsString().nullish(),
  agent_name: z.string().max(256).nullish(),
  model_calls: z.number().int().nonnegative().optional(),
  model_id: z.string().max(128).nullish(),
  agentos_run_id: z.string().max(128).nullish(),
  steps: z.array(workspaceStep).max(20).optional(),
})

export const workspaceAssistantView = z.object({
  memories: z
    .array(
      z.object({
        id: z.uuid(),
        value: memoryValue,
        sourceThreadId: z.uuid(),
        sourceTurnId: z.uuid(),
        updatedAt: z.iso.datetime({ offset: true }),
      }),
    )
    .max(16)
    .optional(),
  agents: z
    .array(
      z.object({
        id: zodBigintIdAsString(),
        name: z.string(),
        mcpGroups: z.array(javisMcpGroup).optional(),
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
