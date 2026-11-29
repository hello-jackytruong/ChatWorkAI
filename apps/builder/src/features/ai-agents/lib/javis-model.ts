import { aiAgentProviderModels } from "@chatbotx.io/database/partials"

const modelId = /^[a-zA-Z0-9._:-]{1,128}$/

export function javisOpenAIModel(models: unknown): string | undefined {
  const model = aiAgentProviderModels
    .parse(models)
    .find((entry) => "provider" in entry && entry.provider === "openai")?.model
  return model && modelId.test(model) ? model : undefined
}
