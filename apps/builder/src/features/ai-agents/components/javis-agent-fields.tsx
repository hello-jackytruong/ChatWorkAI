"use client"

import { aiChatProviders } from "@chatbotx.io/ai"
import { SelectField } from "@chatbotx.io/ui/components/form/select-field"
import { useTranslations } from "next-intl"

const openAI = aiChatProviders.find(
  (provider) => provider.provider === "openai",
)

export function JavisAgentFields({ modelIndex }: { modelIndex: number }) {
  const t = useTranslations()
  if (modelIndex < 0 || !openAI) {
    return null
  }
  return (
    <SelectField
      label={t("aiAgent.javisModel")}
      name={`models.${modelIndex}.model`}
      options={openAI.modelOptions}
      required
    />
  )
}
