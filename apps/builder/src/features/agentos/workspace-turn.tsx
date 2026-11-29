"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"

import { SparklesIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import type { z } from "zod"
import { JavisEvidence } from "./workspace-evidence"
import type { workspaceAssistantView } from "./workspace-schema"

type Turn = NonNullable<z.infer<typeof workspaceAssistantView>["turns"]>[number]
type Step = NonNullable<Turn["steps"]>[number]

function showInline(step: Step) {
  return step.tool === "count_inbound_contacts" && step.status === "succeeded"
}

export function JavisTurn({
  turn,
  workspaceId,
  onApprove,
  approvingStepId,
}: {
  turn: Turn
  workspaceId: string
  onApprove: (turnId: string, stepId: string) => void
  approvingStepId: string | undefined
}) {
  const t = useTranslations()
  return (
    <article className="flex flex-col gap-3" id={`javis-turn-${turn.id}`}>
      <p className="max-w-[85%] self-end whitespace-pre-wrap break-words rounded-2xl bg-primary/10 px-4 py-3 text-sm">
        {turn.request}
      </p>
      <div className="flex items-start gap-3">
        <SparklesIcon
          aria-hidden
          className="mt-1 size-4 shrink-0 text-primary"
        />
        <div className="min-w-0 flex-1">
          {turn.status === "thinking" && (
            <p className="text-muted-foreground text-sm" role="status">
              {t("agentos.workspace.processing")}
            </p>
          )}
          {turn.status === "failed" && (
            <p className="text-destructive text-sm" role="alert">
              {t("agentos.workspace.runError")}
            </p>
          )}
          {turn.status === "answered" && (
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
              {turn.text}
            </p>
          )}
          {turn.steps?.map((step, index) =>
            showInline(step) && step.result !== undefined ? (
              <JavisEvidence
                // biome-ignore lint/suspicious/noArrayIndexKey: The persisted step log is append-only and has no IDs.
                key={`${turn.id}:${index}`}
                result={step.result}
                tool={step.tool}
                workspaceId={workspaceId}
              />
            ) : null,
          )}
          {turn.steps?.map((step) =>
            step.id && step.status === "pending" ? (
              <div className="mt-3 rounded-lg border p-3 text-sm" key={step.id}>
                <p className="font-semibold">
                  {t("agentos.workspace.confirmChange")}
                </p>
                <p className="mt-1 break-words text-muted-foreground">
                  {step.tool}
                </p>
                {step.result !== undefined && (
                  <JavisEvidence
                    result={step.result}
                    tool={step.tool}
                    workspaceId={workspaceId}
                  />
                )}
                <Button
                  className="mt-3"
                  disabled={Boolean(approvingStepId)}
                  onClick={() => {
                    if (step.id) {
                      onApprove(turn.id, step.id)
                    }
                  }}
                  size="sm"
                  type="button"
                >
                  {approvingStepId === step.id
                    ? t("agentos.workspace.applyingChange")
                    : t("agentos.workspace.approveChange")}
                </Button>
              </div>
            ) : null,
          )}
          {turn.steps && turn.steps.length > 0 && (
            <details className="mt-3 rounded-lg border bg-muted/20 px-3 py-2 text-sm">
              <summary className="cursor-pointer font-medium">
                {t("agentos.workspace.steps")}
              </summary>
              <ol className="mt-2 flex flex-col gap-2">
                {turn.steps.map((step, index) => (
                  <li
                    className="min-w-0 border-t pt-2"
                    // biome-ignore lint/suspicious/noArrayIndexKey: The persisted step log is append-only and has no IDs.
                    key={`${turn.id}:${index}`}
                  >
                    <p className="break-words font-medium">
                      {step.tool}{" "}
                      <span className="font-normal text-muted-foreground">
                        · {step.status}
                      </span>
                    </p>
                    {step.result !== undefined && !showInline(step) && (
                      <JavisEvidence
                        result={step.result}
                        tool={step.tool}
                        workspaceId={workspaceId}
                      />
                    )}
                  </li>
                ))}
              </ol>
            </details>
          )}
          {turn.agentos_run_id && (
            <p className="mt-2 break-all text-muted-foreground text-xs">
              {t("agentos.runId")} {turn.agentos_run_id}
            </p>
          )}
        </div>
      </div>
    </article>
  )
}
