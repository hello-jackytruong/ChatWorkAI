"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import { CopyIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useCopyToClipboard } from "usehooks-ts"

export function ThreadLink({ threadId }: { threadId: string }) {
  const t = useTranslations()
  const [, copy] = useCopyToClipboard()

  return (
    <div className="flex items-center gap-2 border-b px-5 py-1 text-muted-foreground text-xs">
      <a className="truncate underline" href={`?thread=${threadId}`}>
        {t("agentos.workspace.threadId")} · {threadId}
      </a>
      <Button
        aria-label={t("actions.copyId")}
        className="size-7"
        onClick={async () => {
          if (await copy(threadId)) {
            toast.success(t("messages.copiedToClipboard"))
          } else {
            toast.error(t("messages.copyFailed"))
          }
        }}
        size="icon"
        variant="ghost"
      >
        <CopyIcon aria-hidden />
      </Button>
    </div>
  )
}
