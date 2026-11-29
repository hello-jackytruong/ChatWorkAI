"use client"

import { buttonVariants } from "@chatbotx.io/ui/components/ui/button"
import Link from "next/link"
import { useTranslations } from "next-intl"

export type JavisWorkspaceSettings = {
  enabled: boolean
  openAIConnected: boolean
}

export function JavisWorkspaceStatus({
  workspaceId,
  settings,
}: {
  workspaceId: string
  settings: JavisWorkspaceSettings
}) {
  const t = useTranslations()
  return (
    <section
      aria-label={t("agentos.title")}
      className="mb-5 grid gap-2 rounded-md border p-4"
    >
      <h2 className="font-semibold">{t("agentos.title")}</h2>
      <p className="text-sm">
        {settings.enabled
          ? t("aiAgent.javisEnabled")
          : t("aiAgent.javisDisabled")}
      </p>
      {settings.enabled && (
        <p className="text-muted-foreground text-sm">
          {t("agentos.workspace.modelSelection")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>
          {t("fields.openai.label")} ·{" "}
          {settings.openAIConnected
            ? t("zaloAccount.connected")
            : t("zaloAccount.disconnected")}
        </span>
        <Link
          className={buttonVariants({ variant: "outline", size: "sm" })}
          href={`/space/${workspaceId}/settings/integrations/openai`}
        >
          {t("aiAgent.openAISettings")}
        </Link>
        {settings.enabled && (
          <Link
            className={buttonVariants({ variant: "outline", size: "sm" })}
            href={`/space/${workspaceId}/javis`}
          >
            {t("agentos.title")}
          </Link>
        )}
      </div>
    </section>
  )
}
