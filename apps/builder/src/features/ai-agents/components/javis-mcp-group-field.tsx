"use client"

import { javisMcpGroup } from "@chatbotx.io/database/partials"
import { MultiSelectField } from "@chatbotx.io/ui/components/form/multi-select-field"
import { useTranslations } from "next-intl"
import type { CreateAIAgentRequest } from "../schema/action"

export function JavisMcpGroupField() {
  const t = useTranslations("aiAgent.javisTools")
  return (
    <MultiSelectField<CreateAIAgentRequest>
      label={t("title")}
      name="javisMcpGroups"
      options={javisMcpGroup.options.map((value) => ({
        label: t(value),
        value,
      }))}
      placeholder={t("off")}
    />
  )
}
