"use client"

import { aiChatProviders } from "@chatbotx.io/ai"
import { SelectField } from "@chatbotx.io/ui/components/form/select-field"
import { SwitchField } from "@chatbotx.io/ui/components/form/switch-field"
import { useTranslations } from "next-intl"

const openAI = aiChatProviders.find(
  (provider) => provider.provider === "openai",
)

export function JavisAgentFields({ modelIndex }: { modelIndex: number }) {
  const t = useTranslations()
  return (
    <>
      {modelIndex >= 0 && openAI && (
        <SelectField
          label={t("aiAgent.javisModel")}
          name={`models.${modelIndex}.model`}
          options={openAI.modelOptions}
          required
        />
      )}
      <SwitchField label={t("aiAgent.allowJavisSend")} name="javisCanSend" />
    </>
  )
}
