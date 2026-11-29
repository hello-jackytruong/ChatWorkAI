import { aiAgentService, integrationOpenAIService } from "@chatbotx.io/business"
import { secretTextAuthSchema } from "@chatbotx.io/sdk"
import { ORPCError } from "@orpc/server"
import { javisOpenAIModel } from "@/features/ai-agents/lib/javis-model"

export async function getPilotAgent(workspaceId: string, id: string) {
  const agent = await aiAgentService.findByIdForWorkspace({ workspaceId, id })
  if (!agent) {
    throw new ORPCError("NOT_FOUND")
  }
  return agent
}

export async function canPilotAgentSend(workspaceId: string, id: string) {
  const agent = await aiAgentService.findByIdForWorkspace({ workspaceId, id })
  return agent?.javisCanSend === true
}

export function pilotModel(models: unknown) {
  const model = javisOpenAIModel(models)
  if (!model) {
    throw new ORPCError("PILOT_MODEL_REQUIRED", { status: 422 })
  }
  return model
}

export async function requireWorkspaceOpenAIKey(workspaceId: string) {
  const row = await integrationOpenAIService.findByWorkspaceId(workspaceId)
  const auth = secretTextAuthSchema.safeParse(row?.auth)
  if (!auth.success) {
    throw new ORPCError("PILOT_CONNECTION_REQUIRED", { status: 422 })
  }
  return auth.data.secretText
}
