"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"

import { SparklesIcon } from "lucide-react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { z } from "zod"
import { hasMessageSources, JavisEvidence } from "./workspace-evidence"
import type { workspaceAssistantView } from "./workspace-schema"

type Turn = NonNullable<z.infer<typeof workspaceAssistantView>["turns"]>[number]
type Step = NonNullable<Turn["steps"]>[number]

const memoryReceiptKey = {
  saved: "agentos.workspace.memorySaved",
  too_long: "agentos.workspace.memoryTooLong",
  full: "agentos.workspace.memoryFull",
} as const

const proposalDetails = z.object({
  proposed: z.record(z.string(), z.unknown()),
  parentStepId: z.string().optional(),
  followUp: z
    .object({
      tool: z.literal("contacts_add_tags"),
      tagName: z.string().min(1),
      contactName: z.string(),
      contactId: z.string().regex(/^\d+$/),
    })
    .optional(),
  outcome: z.unknown().optional(),
})

function showInline(step: Step) {
  return (
    step.status === "succeeded" &&
    (step.tool === "count_inbound_contacts" || hasMessageSources(step.result))
  )
}

const sendPreview = z.object({
  currentState: z.object({
    name: z.string(),
    inboxName: z.string(),
    contactId: z.string(),
    contactInboxId: z.string(),
    conversationId: z.string().regex(/^\d+$/),
  }),
  proposed: z.object({ text: z.string().optional(), clientId: z.string() }),
  outcome: z
    .object({ commandId: z.string(), receipt: z.string().optional() })
    .nullish(),
})
const savedDelivery = z.object({
  delivery: z
    .object({
      status: z.string(),
      commandId: z.string().nullish(),
      receipt: z.string().optional(),
      recipient: z.unknown(),
    })
    .nullable(),
})

function ReceiptLookup({
  step,
  workspaceId,
}: {
  step: Step
  workspaceId: string
}) {
  const t = useTranslations()
  const parsed = savedDelivery.safeParse(step.result)
  if (step.status !== "succeeded" || !parsed.success) {
    return <p role="status">{t("agentos.unavailable")}</p>
  }
  const record = parsed.data.delivery
  if (!record) {
    return <p role="status">{t("messages.noResults")}</p>
  }
  return (
    <SendReceipt
      step={{
        tool: step.tool,
        status: record.status,
        result: {
          currentState: record.recipient,
          proposed: { clientId: record.commandId },
          outcome: { commandId: record.commandId, receipt: record.receipt },
        },
      }}
      workspaceId={workspaceId}
    />
  )
}

const sendStatus = {
  pending: "agentos.approval",
  canceled: "broadcasts.status.cancelled",
  executing: "agentos.workspace.waitingChannel",
  queued: "agentos.workspace.waitingChannel",
  unknown: "agentos.unknown",
  failed: "zaloAccount.evidence.failed",
  succeeded: "zaloAccount.evidence.applied",
} as const

const changeStatus = {
  canceled: "broadcasts.status.cancelled",
  executing: "agentos.workspace.applyingChange",
  queued: "agentos.workspace.applyingChange",
  succeeded: "fields.status.completed",
  failed: "agentos.workspace.changeFailed",
  unknown: "agentos.workspace.changeUnknown",
} as const

function SendReceipt({
  step,
  workspaceId,
  onApprove,
  onCancel,
  busy,
}: {
  step: Step
  workspaceId: string
  onApprove?: () => void
  onCancel?: () => void
  busy?: boolean
}) {
  const t = useTranslations()
  const preview = sendPreview.safeParse(step.result)
  const ack = preview.data?.outcome
  const status =
    step.status === "succeeded" &&
    !(ack?.receipt && ack.commandId === preview.data?.proposed.clientId)
      ? "unknown"
      : step.status
  return (
    <div className="mt-3 rounded-lg border p-3 text-sm">
      <p className="font-semibold" role="status">
        {status === "pending" && !onApprove
          ? t("agentos.workspace.applyingChange")
          : t(
              sendStatus[status as keyof typeof sendStatus] ??
                "agentos.unknown",
            )}
      </p>
      {!preview.success &&
        step.tool === "messages_create" &&
        step.status === "failed" && (
          <p className="mt-2">{t("agentos.workspace.selectSendRecipient")}</p>
        )}
      {preview.success && (
        <>
          <Link
            className="text-primary underline"
            href={`/space/${workspaceId}/inbox?conversationId=${preview.data.currentState.conversationId}`}
          >
            {preview.data.currentState.name} #
            {preview.data.currentState.contactId} ·{" "}
            {preview.data.currentState.inboxName} ·{" "}
            {t("fields.zaloAccount.label")} #
            {preview.data.currentState.contactInboxId}
          </Link>
          {preview.data.proposed.text && (
            <p className="mt-2 whitespace-pre-wrap break-words">
              {preview.data.proposed.text}
            </p>
          )}
          {status === "succeeded" && ack?.receipt && (
            <p className="mt-1 break-all text-muted-foreground text-xs">
              {ack.receipt === "accepted_without_id"
                ? t("zaloAccount.evidence.acceptedWithoutId")
                : `${t("agentos.references")} · ${ack.receipt}`}
            </p>
          )}
          {step.status === "pending" && onApprove && onCancel && (
            <div className="flex gap-2">
              <Button
                className="mt-3"
                disabled={busy}
                onClick={onApprove}
                size="sm"
                type="button"
              >
                {t("agentos.approve")}
              </Button>
              <Button
                className="mt-3"
                disabled={busy}
                onClick={onCancel}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("actions.cancel")}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function JavisTurn({
  turn,
  workspaceId,
  onApprove,
  approvingStepId,
}: {
  turn: Turn
  workspaceId: string
  onApprove: (turnId: string, stepId: string, decision?: "cancel") => void
  approvingStepId: string | undefined
}) {
  const t = useTranslations()
  const visibleResult = turn.steps?.some(
    (step) =>
      Boolean(step.id) ||
      step.tool === "get_message_delivery" ||
      showInline(step),
  )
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
          <span className="inline-block rounded border px-1.5 py-0.5 text-muted-foreground text-xs">
            {t(
              turn.execution_mode === "full"
                ? "agentos.workspace.fullMode"
                : "agentos.workspace.safeMode",
            )}
          </span>
          {(turn.agent_name || turn.agent_id) && (
            <p className="mb-1 text-muted-foreground text-xs">
              {turn.agent_name || `#${turn.agent_id}`}
              {turn.model_id && ` · ${turn.model_id}`}
            </p>
          )}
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
          {turn.status === "answered" &&
            !turn.text &&
            !turn.memory_status &&
            !visibleResult && (
              <p className="text-muted-foreground text-sm" role="status">
                {t("agentos.workspace.unverifiedResult")}
              </p>
            )}
          {turn.memory_status && (
            <p className="text-sm" role="status">
              {t(memoryReceiptKey[turn.memory_status])}
            </p>
          )}
          {turn.status === "answered" &&
            turn.text &&
            !turn.steps?.some((step) =>
              ["messages_create", "get_message_delivery"].includes(step.tool),
            ) && (
              <div className="space-y-3 break-words text-sm leading-relaxed [&_a]:text-primary [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_code]:rounded [&_code]:bg-muted [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-3 [&_strong]:font-semibold [&_td]:border [&_td]:p-2 [&_th]:border [&_th]:p-2 [&_ul]:list-disc [&_ul]:pl-5">
                <Markdown
                  disallowedElements={["img"]}
                  remarkPlugins={[remarkGfm]}
                  skipHtml
                >
                  {turn.text}
                </Markdown>
              </div>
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
          {turn.steps?.map((step, index) => {
            if (step.tool === "get_message_delivery") {
              return (
                <ReceiptLookup
                  // biome-ignore lint/suspicious/noArrayIndexKey: Read steps have no public IDs.
                  key={`${turn.id}:${index}`}
                  step={step}
                  workspaceId={workspaceId}
                />
              )
            }
            if (!step.id) {
              return null
            }
            const details = proposalDetails.safeParse(step.result)
            const follow = details.data?.followUp
            const validPlan =
              !follow ||
              (step.tool === "tags_create" &&
                follow.tagName === details.data?.proposed.name)
            const canDecide =
              turn.execution_mode !== "full" &&
              details.success &&
              !details.data.parentStepId &&
              validPlan
            const stepId = step.id
            if (step.tool === "messages_create") {
              return (
                <SendReceipt
                  busy={Boolean(approvingStepId)}
                  key={stepId}
                  onApprove={
                    canDecide ? () => onApprove(turn.id, stepId) : undefined
                  }
                  onCancel={
                    canDecide
                      ? () => onApprove(turn.id, stepId, "cancel")
                      : undefined
                  }
                  step={step}
                  workspaceId={workspaceId}
                />
              )
            }
            if (step.status !== "pending") {
              const status =
                step.status === "succeeded" && details.data?.outcome == null
                  ? "unknown"
                  : step.status
              return (
                <p className="mt-2 text-sm" key={stepId} role="status">
                  {step.tool} ·{" "}
                  {t(
                    changeStatus[status as keyof typeof changeStatus] ??
                      "agentos.workspace.unverifiedResult",
                  )}
                </p>
              )
            }
            if (!canDecide) {
              return (
                <p
                  className="text-muted-foreground text-sm"
                  key={stepId}
                  role="status"
                >
                  {t(
                    details.success && validPlan
                      ? "agentos.workspace.applyingChange"
                      : "agentos.workspace.unverifiedResult",
                  )}
                </p>
              )
            }
            return (
              <div className="mt-3 rounded-lg border p-3 text-sm" key={stepId}>
                <p className="font-semibold">
                  {t("agentos.workspace.confirmChange")}
                </p>
                {follow ? (
                  <p className="mt-1 break-words">
                    {t("agentos.workspace.tagFollowUp", {
                      tag: follow.tagName,
                      contact: follow.contactName,
                      id: follow.contactId,
                    })}
                  </p>
                ) : (
                  <>
                    <p className="mt-1 break-words text-muted-foreground">
                      {step.tool}
                    </p>
                    <JavisEvidence
                      result={details.data.proposed}
                      tool={step.tool}
                      workspaceId={workspaceId}
                    />
                  </>
                )}
                <div className="mt-3 flex gap-2">
                  <Button
                    disabled={Boolean(approvingStepId)}
                    onClick={() => onApprove(turn.id, stepId)}
                    size="sm"
                    type="button"
                  >
                    {approvingStepId === stepId
                      ? t("agentos.workspace.applyingChange")
                      : t("agentos.workspace.approveChange")}
                  </Button>
                  <Button
                    disabled={Boolean(approvingStepId)}
                    onClick={() => onApprove(turn.id, stepId, "cancel")}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {t("actions.cancel")}
                  </Button>
                </div>
              </div>
            )
          })}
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
          {turn.model_calls !== undefined && (
            <p className="text-muted-foreground text-xs">
              {t("agentos.workspace.runCounts", {
                models: turn.model_calls,
                tools: turn.steps?.length ?? 0,
              })}
            </p>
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
