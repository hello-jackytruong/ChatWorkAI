"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@chatbotx.io/ui/components/ui/dialog"
import { Textarea } from "@chatbotx.io/ui/components/ui/textarea"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslations } from "next-intl"
import { useId, useState } from "react"
import { client } from "@/lib/orpc/orpc"
import { useAIAgentSelectOptions } from "../ai-agents/hooks/use-ai-agents"
import type { ListConversationItemResource } from "../conversations/schema/resource"
import type { PilotInput, PilotState } from "./schema"

type Target = Pick<
  PilotInput,
  "workspaceId" | "conversationId" | "agentId" | "contactInboxId"
>
type Props = { workspaceId: string; conversation: ListConversationItemResource }

export function PilotLauncher(props: Props) {
  const t = useTranslations()
  const [open, setOpen] = useState(false)
  if (!props.conversation.contactInboxes.length) {
    return null
  }
  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <DialogTrigger
        render={
          <Button size="sm" variant="outline">
            {t("agentos.title")}
          </Button>
        }
      />
      {open && (
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("agentos.title")}</DialogTitle>
            <DialogDescription>
              {t("agentos.description", {
                name:
                  props.conversation.contact?.fullName ||
                  props.conversation.contactId,
              })}
            </DialogDescription>
          </DialogHeader>
          <PilotSelectors {...props} />
        </DialogContent>
      )}
    </Dialog>
  )
}

function PilotSelectors({ workspaceId, conversation }: Props) {
  const t = useTranslations()
  const { options, isError } = useAIAgentSelectOptions(workspaceId)
  const [selectedAgent, setAgent] = useState("")
  const [selectedInbox, setInbox] = useState(conversation.contactInboxes[0]?.id)
  const agent =
    options.find((option) => option.value === selectedAgent) ?? options[0]
  const inbox = conversation.contactInboxes.find(
    (item) => item.id === selectedInbox,
  )
  return (
    <>
      <label className="grid gap-1 text-sm">
        {t("fields.aiAgent.label")}
        <select
          className="rounded-md border bg-background p-2"
          onChange={(e) => setAgent(e.target.value)}
          value={agent?.value ?? ""}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 text-sm">
        {t("fields.inbox.label")}
        <select
          className="rounded-md border bg-background p-2"
          onChange={(e) => setInbox(e.target.value)}
          value={inbox?.id ?? ""}
        >
          {conversation.contactInboxes.map((item) => (
            <option key={item.id} value={item.id}>
              {item.inbox.name} · {item.channel} · {item.id}
            </option>
          ))}
        </select>
      </label>
      {isError && <p role="alert">{t("fields.aiAgent.loadError")}</p>}
      {agent && inbox && (
        <PilotChat
          agentName={agent.label}
          canSend={inbox.channel === "zaloAccount"}
          key={`${workspaceId}:${conversation.id}:${agent.value}:${inbox.id}`}
          target={{
            workspaceId,
            conversationId: conversation.id,
            contactInboxId: inbox.id,
            agentId: agent.value,
          }}
        />
      )}
    </>
  )
}

const statusKey = {
  empty: "metaConversions.status.ready",
  thinking: "actions.loading",
  answered: "agentos.answered",
  pending: "agentos.approval",
  dispatch: "googleAds.events.status.sending",
  dispatching: "googleAds.events.status.sending",
  applied: "agentos.accepted",
  unknown: "agentos.unknown",
  failed: "messages.failed",
  rejected: "zaloAccount.groupManagement.memberOutcome.rejected",
  queued: "aiFiles.processingRun.status.queued",
} as const satisfies Record<PilotState["status"], string>

function pilotErrorMessage(error: unknown) {
  if (error && typeof error === "object" && "code" in error) {
    if (error.code === "PILOT_MODEL_REQUIRED") {
      return "agentos.modelRequired"
    }
    if (error.code === "PILOT_CONNECTION_REQUIRED") {
      return "agentos.connectionRequired"
    }
  }
  return "agentos.unavailable"
}

function PilotChat({
  agentName,
  canSend,
  target,
}: {
  agentName: string
  canSend: boolean
  target: Target
}) {
  const t = useTranslations()
  const queryClient = useQueryClient()
  const [message, setMessage] = useState("")
  const [historyRun, setHistoryRun] = useState("")
  const messageInputId = useId()
  const queryKey = ["agentos", target]
  const state = useQuery({
    queryKey,
    queryFn: () => client.agentosAPI.interact({ ...target, action: "status" }),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      query.state.data?.status === "thinking" ? 2000 : false,
  })
  const mutation = useMutation({
    mutationFn: (input: PilotInput) => client.agentosAPI.interact(input),
    retry: false,
    onSuccess: async (result, input) => {
      queryClient.setQueryData(queryKey, result)
      if (input.action === "chat") {
        setMessage("")
      }
      await state.refetch()
    },
    onError: () => state.refetch(),
  })
  const history = useQuery({
    queryKey: ["agentos-history", target, historyRun],
    queryFn: () =>
      client.agentosAPI.interact({
        ...target,
        action: "status",
        runId: historyRun,
      }),
    enabled: !!historyRun,
    retry: false,
    gcTime: 0,
  })
  const displayed = historyRun ? history : state
  const result = displayed.isError || state.isError ? undefined : displayed.data
  const latestRunId = state.data?.run_id
  const olderRuns =
    state.data?.recent_runs?.filter((entry) => entry.run_id !== latestRunId) ??
    []
  const busy = displayed.isFetching || mutation.isPending
  const canChat =
    !!result &&
    !["pending", "thinking", "dispatching", "dispatch"].includes(result.status)
  return (
    <div className="grid gap-3">
      {(olderRuns.length > 0 || historyRun) && !state.isError && (
        <label className="grid gap-1 text-sm">
          {t("zaloAccount.historySync.conversationHistory")}
          <select
            aria-label={t("zaloAccount.historySync.conversationHistory")}
            className="rounded-md border bg-background p-2"
            disabled={mutation.isPending}
            onChange={(event) => setHistoryRun(event.target.value)}
            value={historyRun}
          >
            <option value="">{t("agentos.latest")}</option>
            {olderRuns.map((entry) => (
              <option key={entry.run_id} value={entry.run_id}>
                {entry.request || entry.run_id} · {t(statusKey[entry.status])}
              </option>
            ))}
          </select>
        </label>
      )}
      {result && (
        <section aria-live="polite" className="grid gap-2">
          <span className="text-muted-foreground text-sm">
            {t(statusKey[result.status])}
          </span>
          {result.status === "empty" && (
            <p>
              {result.introduction ||
                t("agentos.greeting", { name: agentName })}
            </p>
          )}
          {result.status === "answered" && (
            <p className="whitespace-pre-wrap">{result.text}</p>
          )}
          {result.draft && (
            <blockquote className="whitespace-pre-wrap border-s-2 ps-3">
              {result.draft}
            </blockquote>
          )}
          {result.run_id && (
            <details className="text-xs">
              <summary>{t("agentos.references")}</summary>
              <dl className="grid gap-1 break-all">
                <dt>{t("agentos.taskId")}</dt>
                <dd>{result.run_id}</dd>
                {result.agentos_run_id && (
                  <>
                    <dt>{t("agentos.runId")}</dt>
                    <dd>{result.agentos_run_id}</dd>
                  </>
                )}
              </dl>
            </details>
          )}
          {result.receipt && (
            <code className="break-all text-xs">{result.receipt}</code>
          )}
          {!!result.source_ids?.length && (
            <details>
              <summary>{t("agentos.sources")}</summary>
              {result.source_ids.map((pointer) => (
                <PilotSource key={pointer} pointer={pointer} target={target} />
              ))}
            </details>
          )}
        </section>
      )}
      {(state.isError || displayed.isError || mutation.isError) && (
        <p role="alert">
          {t(
            pilotErrorMessage(mutation.error ?? displayed.error ?? state.error),
          )}
        </p>
      )}
      {historyRun && state.isError && (
        <Button
          onClick={() => {
            setHistoryRun("")
            return state.refetch()
          }}
          variant="outline"
        >
          {t("agentos.latest")}
        </Button>
      )}
      {!historyRun && result?.status === "pending" && result.run_id && (
        <div className="flex flex-wrap gap-2">
          {canSend && result.can_approve && (
            <Button
              disabled={busy}
              onClick={() => {
                if (result.run_id) {
                  mutation.mutate({
                    ...target,
                    action: "approve",
                    runId: result.run_id,
                  })
                }
              }}
            >
              {t("agentos.approve")}
            </Button>
          )}
          <Button
            disabled={busy}
            onClick={() => {
              if (result.run_id) {
                mutation.mutate({
                  ...target,
                  action: "reject",
                  runId: result.run_id,
                })
              }
            }}
            variant="outline"
          >
            {t("zaloAccount.groupManagement.reject")}
          </Button>
          {(!canSend || result.can_approve === false) && (
            <p className="text-muted-foreground text-sm">
              {canSend ? t("aiAgent.readOnly") : t("agentos.readOnly")}
            </p>
          )}
        </div>
      )}
      {!historyRun && (
        <form
          className="grid gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (canChat && !busy && message.trim()) {
              mutation.mutate({
                ...target,
                action: "chat",
                message: message.trim(),
              })
            }
          }}
        >
          <label className="grid gap-1 text-sm" htmlFor={messageInputId}>
            {t("agentos.question")}
            <Textarea
              disabled={busy || !canChat}
              id={messageInputId}
              maxLength={4000}
              onChange={(e) => setMessage(e.target.value)}
              value={message}
            />
          </label>
          <div className="flex gap-2">
            <Button
              disabled={busy || !canChat || !message.trim()}
              type="submit"
            >
              {t("actions.send")}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                mutation.reset()
                return state.refetch()
              }}
              type="button"
              variant="outline"
            >
              {t("inboundWebhooks.requests.refresh")}
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

function PilotSource({ target, pointer }: { target: Target; pointer: string }) {
  const t = useTranslations()
  const [open, setOpen] = useState(false)
  const [messageId, createdAt] = pointer.split("@")
  const source = useQuery({
    queryKey: ["agentos-source", target, pointer],
    queryFn: () =>
      client.agentosAPI.source({
        ...target,
        messageId: messageId ?? "",
        createdAt: createdAt ?? "",
      }),
    enabled: open && !!createdAt,
    retry: false,
    gcTime: 0,
  })
  if (!(messageId && createdAt)) {
    return null
  }
  return (
    <div className="py-1 text-sm">
      <Button
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        size="sm"
        variant="link"
      >
        {messageId}
      </Button>
      {open && (
        <p className="whitespace-pre-wrap">
          {source.isError
            ? t("agentos.unavailable")
            : (source.data?.text ?? t("actions.loading"))}
        </p>
      )}
    </div>
  )
}
