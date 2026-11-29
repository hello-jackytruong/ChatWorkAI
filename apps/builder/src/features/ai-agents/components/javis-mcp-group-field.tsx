"use client"

import { javisMcpGroup } from "@chatbotx.io/database/partials"
import { MultiSelectField } from "@chatbotx.io/ui/components/form/multi-select-field"
import { useTranslations } from "next-intl"
import { javisGroupLabel } from "../lib/javis-group-label"
import type { CreateAIAgentRequest } from "../schema/action"

export function JavisMcpGroupField() {
  const t = useTranslations()
  return (
    <MultiSelectField<CreateAIAgentRequest>
      label={t("aiAgent.javisTools.title")}
      name="javisMcpGroups"
      options={javisMcpGroup.options.map((value) => ({
        label: t(javisGroupLabel(value)),
        value,
      }))}
      placeholder={t("aiAgent.javisTools.off")}
    />
  )
}
