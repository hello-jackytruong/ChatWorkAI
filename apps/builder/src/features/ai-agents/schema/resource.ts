import { javisMcpGroup } from "@chatbotx.io/database/partials"
import { aiAgentModel, createSelectSchema } from "@chatbotx.io/database/schema"
import { z } from "zod"

export const aiAgentResourceSchema = createSelectSchema(aiAgentModel, {
  javisMcpGroups: z.array(javisMcpGroup).nullable().default(null),
  javisCanSend: z.boolean().default(false),
  introduction: z.string().max(1000).nullable().default(null),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
})

export const publicAIAgentResourceSchema = aiAgentResourceSchema.omit({
  actionPrompt: true,
  actionRules: true,
})

export function toPublicAIAgentResource<T extends Record<string, unknown>>(
  agent: T,
): Omit<T, "actionPrompt" | "actionRules"> {
  const {
    actionPrompt: _actionPrompt,
    actionRules: _actionRules,
    ...publicAgent
  } = agent
  return publicAgent
}
