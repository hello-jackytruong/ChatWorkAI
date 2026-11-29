"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import { Switch } from "@chatbotx.io/ui/components/ui/switch"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@chatbotx.io/ui/components/ui/tabs"
import { Textarea } from "@chatbotx.io/ui/components/ui/textarea"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowUpIcon,
  BrainIcon,
  MessageSquareIcon,
  PlusIcon,
  SparklesIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { type FormEvent, useEffect, useRef, useState } from "react"
import type { z } from "zod"
import { javisGroupLabel } from "@/features/ai-agents/lib/javis-group-label"
import { client } from "@/lib/orpc/orpc"
import { memoryQueryKey, WorkspaceMemory } from "./workspace-memory"
import type { ExecutionMode, workspaceAssistantView } from "./workspace-schema"
import { ThreadLink } from "./workspace-thread-link"
import { JavisTurn } from "./workspace-turn"

type Submission = {
  threadId: string
  requestId: string
  message: string
  executionMode: ExecutionMode
  agentId?: string
}

function getThreadHistoryKey(workspaceId: string, threadId: string | null) {
  return ["javis", workspaceId, "history", threadId] as const
}

const taskStatusKey = {
  thinking: "agentos.workspace.processing",
  answered: "agentos.answered",
  failed: "messages.failed",
} as const

function updateThreadUrl(threadId: string | null) {
  const url = new URL(window.location.href)
  if (threadId) {
    url.searchParams.set("thread", threadId)
  } else {
    url.searchParams.delete("thread")
  }
  url.searchParams.delete("turn")
  url.hash = ""
  window.history.replaceState(window.history.state, "", url)
}

function submissionErrorMessage(error: unknown) {
  if (error && typeof error === "object" && "code" in error) {
    if (error.code === "PILOT_MODEL_REQUIRED") {
      return "agentos.modelRequired"
    }
    if (error.code === "PILOT_CONNECTION_REQUIRED") {
      return "agentos.connectionRequired"
    }
  }
  return "agentos.workspace.sendError"
}

export function WorkspaceAssistant({
  workspaceId,
  initialThreadId,
  initialSourceTurnId,
}: {
  workspaceId: string
  initialThreadId?: string
  initialSourceTurnId?: string
}) {
  const t = useTranslations()
  const cache = useQueryClient()
  const [selectedThread, selectThread] = useState<string | null | undefined>(
    initialThreadId,
  )
  const [sourceTurnId, setSourceTurnId] = useState(initialSourceTurnId)
  const sourceScrolled = useRef(false)
  const [panel, setPanel] = useState("history")
  const [agentId, setAgentId] = useState("")
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("safe")
  const [draft, setDraft] = useState("")
  const pending = useRef<Submission | null>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const threadKey = ["javis", workspaceId, "threads"] as const
  const threads = useQuery({
    gcTime: 0,
    queryKey: threadKey,
    queryFn: () => client.agentosAPI.workspace({ action: "list", workspaceId }),
  })
  const agents = threads.data?.agents ?? []
  const effectiveAgentId = agents.some((agent) => agent.id === agentId)
    ? agentId
    : ""
  const defaultAgent = agents.find(
    (agent) => agent.id === threads.data?.defaultAgentId,
  )
  const selectedAgent =
    agents.find((agent) => agent.id === effectiveAgentId) ?? defaultAgent
  const activeGroups = selectedAgent?.mcpGroups ?? []
  const newestThread = threads.isError
    ? null
    : (threads.data?.threads?.[0]?.id ?? null)
  const threadId = selectedThread === undefined ? newestThread : selectedThread
  const history = useQuery({
    gcTime: 0,
    enabled: threadId !== null,
    queryKey: [...getThreadHistoryKey(workspaceId, threadId), sourceTurnId],
    queryFn: async () =>
      threadId
        ? await client.agentosAPI.workspace({
            action: "history",
            ...(sourceTurnId && { sourceTurnId }),
            workspaceId,
            threadId,
          })
        : { turns: [] },
    refetchInterval: (query) => {
      const turns = query.state.data?.turns ?? []
      if (turns.some((turn) => turn.status === "thinking")) {
        return 1800
      }
      const sends = turns.flatMap(
        (turn) =>
          turn.steps?.filter((step) => step.tool === "messages_create") ?? [],
      )
      if (sends.some((step) => ["queued", "executing"].includes(step.status))) {
        return 4000
      }
      return sends.some((step) => step.status === "unknown") ? 30_000 : false
    },
    retry: 1,
  })
  const turns = history.isError ? [] : (history.data?.turns ?? [])
  const latestMemorySave = turns.findLast(
    (turn) => turn.memory_status === "saved",
  )?.id
  useEffect(() => {
    if (latestMemorySave) {
      cache.invalidateQueries({ queryKey: memoryQueryKey(workspaceId) })
    }
  }, [latestMemorySave, workspaceId, cache])
  const isThinking = turns.some((turn) => turn.status === "thinking")
  const submit = useMutation({
    mutationFn: (submission: Submission) =>
      client.agentosAPI.workspace({
        action: "chat",
        workspaceId,
        ...submission,
      }),
    onSuccess: async (result, { threadId: id }) => {
      if (result.turns !== undefined) {
        cache.setQueryData<z.infer<typeof workspaceAssistantView>>(
          [...getThreadHistoryKey(workspaceId, id), sourceTurnId],
          (previous) => {
            const turnsById = new Map(
              previous?.turns?.map((turn) => [turn.id, turn]),
            )
            for (const turn of result.turns ?? []) {
              turnsById.set(turn.id, turn)
            }
            return { turns: Array.from(turnsById.values()) }
          },
        )
      }
      setDraft("")
      pending.current = null
      selectThread(id)
      updateThreadUrl(id)
      setSourceTurnId(undefined)
      await Promise.all([
        cache.invalidateQueries({ queryKey: threadKey }),
        cache.invalidateQueries({
          queryKey: getThreadHistoryKey(workspaceId, id),
        }),
      ])
    },
  })

  const approve = useMutation({
    mutationFn: (proposal: {
      decision?: "cancel"
      threadId: string
      turnId: string
      stepId: string
    }) => client.agentosAPI.approveWorkspaceWrite({ workspaceId, ...proposal }),
    onSettled: async (_result, _error, { threadId: id }) => {
      await cache.invalidateQueries({
        queryKey: getThreadHistoryKey(workspaceId, id),
      })
    },
  })

  const latestTurn = turns.at(-1)
  const latestTurnId = latestTurn?.id
  const latestTurnStatus = latestTurn?.status
  useEffect(() => {
    if (sourceTurnId) {
      const source = document.getElementById(`javis-turn-${sourceTurnId}`)
      if (source && !sourceScrolled.current) {
        source.scrollIntoView?.({ block: "center" })
        sourceScrolled.current = true
      }
    } else if (latestTurnId && latestTurnStatus) {
      bottom.current?.scrollIntoView?.({ block: "end" })
    }
  }, [latestTurnId, latestTurnStatus, sourceTurnId])

  function openThread(id: string | null) {
    setExecutionMode("safe")
    selectThread(id)
    updateThreadUrl(id)
    setSourceTurnId(undefined)
    sourceScrolled.current = false
    pending.current = null
    setDraft("")
    submit.reset()
    approve.reset()
    composer.current?.focus()
  }

  const isBusy =
    submit.isPending ||
    threads.isPending ||
    isThinking ||
    (threadId !== null && history.isPending)

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const message = draft.trim()
    if (!message || isBusy) {
      return
    }

    // Keep the same request key after a transport failure so a retry finds
    // the accepted run even when its original response was lost.
    const retry = pending.current
    const submission =
      retry?.message === message && (retry.agentId ?? "") === effectiveAgentId
        ? retry
        : {
            threadId: threadId ?? crypto.randomUUID(),
            requestId: crypto.randomUUID(),
            message,
            executionMode,
            ...(effectiveAgentId && { agentId: effectiveAgentId }),
          }
    pending.current = submission
    submit.mutate(submission)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 sm:gap-3 sm:px-5">
          <SparklesIcon aria-hidden className="size-5 text-primary" />
          <h1 className="font-semibold text-lg">{t("agentos.title")}</h1>
          <select
            aria-label={t("agentos.workspace.selectAgent")}
            className="ms-auto min-w-0 max-w-[70%] truncate rounded-md border bg-background px-2 py-1 text-sm"
            disabled={isBusy || agents.length === 0}
            onChange={(event) => {
              setAgentId(event.target.value)
              setExecutionMode("safe")
            }}
            value={effectiveAgentId}
          >
            <option value="">
              {defaultAgent
                ? t("agentos.workspace.defaultAgent", {
                    name: defaultAgent.name,
                    model: defaultAgent.javisModel ?? "",
                  })
                : t("agentos.workspace.noAgent")}
            </option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name} · {agent.javisModel}
              </option>
            ))}
          </select>
          <div
            className="flex items-center gap-2 text-sm"
            title={t("agentos.workspace.modeHint")}
          >
            <Switch
              aria-label={t("agentos.workspace.fullMode")}
              checked={executionMode === "full"}
              disabled={
                submit.isPending ||
                (submit.isError && pending.current?.message === draft.trim())
              }
              onCheckedChange={(checked) =>
                setExecutionMode(checked ? "full" : "safe")
              }
              size="sm"
            />
            {t(
              executionMode === "full"
                ? "agentos.workspace.fullMode"
                : "agentos.workspace.safeMode",
            )}
          </div>
          <details className="relative shrink-0">
            <summary className="cursor-pointer rounded-md border px-2 py-1 text-sm">
              {t("aiAgent.javisTools.title")}
            </summary>
            <div className="absolute end-0 z-10 mt-1 max-h-80 w-48 overflow-auto rounded-md border bg-background p-3 text-sm shadow">
              {activeGroups.map((group) => (
                <div key={group}>{t(javisGroupLabel(group))}</div>
              ))}
              {activeGroups.length === 0 && t("aiAgent.javisTools.off")}
            </div>
          </details>
          <Button
            aria-label={t("agentos.workspace.memory")}
            aria-pressed={panel === "memory"}
            onClick={() => setPanel("memory")}
            size="icon"
            title={t("agentos.workspace.memory")}
            variant="ghost"
          >
            <BrainIcon aria-hidden />
          </Button>
        </header>
        {threadId && <ThreadLink threadId={threadId} />}

        <div
          aria-label={t("agentos.workspace.history")}
          className="min-h-0 flex-1 overflow-auto px-4 py-6 sm:px-8"
          role="log"
        >
          <div className="mx-auto flex max-w-3xl flex-col gap-7">
            {!(threadId || threads.isPending) && (
              <div className="py-12 text-center">
                <SparklesIcon
                  aria-hidden
                  className="mx-auto mb-4 size-7 text-primary"
                />
                <p className="font-medium text-xl">
                  {t("agentos.workspace.prompt")}
                </p>
                <p className="mt-2 text-muted-foreground text-sm">
                  {t("agentos.workspace.example")}
                </p>
              </div>
            )}
            {history.isError && (
              <div className="text-destructive text-sm" role="alert">
                {t("agentos.workspace.loadError")}{" "}
                <Button
                  onClick={() => history.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {t("agentos.workspace.retry")}
                </Button>
              </div>
            )}
            {turns.map((turn) => (
              <JavisTurn
                approvingStepId={
                  approve.isPending ? approve.variables.stepId : undefined
                }
                key={turn.id}
                onApprove={(turnId, stepId, decision) => {
                  if (threadId && !approve.isPending) {
                    approve.mutate({
                      threadId,
                      turnId,
                      stepId,
                      ...(decision && { decision }),
                    })
                  }
                }}
                turn={turn}
                workspaceId={workspaceId}
              />
            ))}
            <div ref={bottom} />
          </div>
        </div>

        <form
          className="shrink-0 border-t bg-background px-4 py-3 sm:px-8"
          onSubmit={send}
        >
          <div className="mx-auto max-w-3xl">
            {(approve.isError ||
              (approve.data &&
                ["failed", "unknown"].includes(approve.data.status))) && (
              <p className="mb-2 text-destructive text-sm" role="alert">
                {t(
                  approve.data?.status === "failed"
                    ? "agentos.workspace.changeFailed"
                    : "agentos.workspace.changeUnknown",
                )}
              </p>
            )}
            {submit.isError && (
              <p className="mb-2 text-destructive text-sm" role="alert">
                {t(submissionErrorMessage(submit.error))}
              </p>
            )}
            <div className="flex items-end gap-2">
              <Textarea
                aria-label={t("agentos.workspace.prompt")}
                className="min-h-11 resize-y"
                maxLength={4000}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={t("agentos.workspace.prompt")}
                readOnly={submit.isPending}
                ref={composer}
                rows={2}
                value={draft}
              />
              <Button
                aria-label={t("agentos.workspace.send")}
                disabled={isBusy || !draft.trim()}
                size="icon"
                type="submit"
              >
                <ArrowUpIcon aria-hidden />
              </Button>
            </div>
          </div>
        </form>
      </section>

      <aside
        aria-label={t("agentos.workspace.history")}
        className="order-first flex max-h-[38dvh] shrink-0 flex-col border-b bg-muted/20 md:order-none md:max-h-none md:w-80 md:border-s md:border-b-0"
      >
        <Tabs
          className="min-h-0 gap-0"
          onValueChange={(value) => setPanel(String(value))}
          value={panel}
        >
          <TabsList className="h-12 w-full rounded-none border-0 border-b bg-transparent px-4 shadow-none">
            <TabsTrigger className="py-2" value="history">
              {t("agentos.workspace.history")}
            </TabsTrigger>
            <TabsTrigger className="py-2" value="memory">
              {t("agentos.workspace.memory")}
            </TabsTrigger>
            <TabsTrigger className="py-2" value="jobs">
              {t("agentos.workspace.jobs")}
            </TabsTrigger>
          </TabsList>
          <TabsContent className="min-h-0 overflow-auto p-2" value="history">
            <Button
              className="mb-2 w-full justify-start"
              disabled={submit.isPending}
              onClick={() => openThread(null)}
              size="sm"
              variant="outline"
            >
              <PlusIcon aria-hidden />
              {t("agentos.workspace.newThread")}
            </Button>
            {threads.isError && (
              <div className="p-2 text-destructive text-sm" role="alert">
                {t("agentos.workspace.loadError")}{" "}
                <Button
                  onClick={() => threads.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {t("agentos.workspace.retry")}
                </Button>
              </div>
            )}
            {threads.isSuccess && !threads.data.threads?.length && (
              <p className="px-2 py-3 text-muted-foreground text-sm">
                {t("agentos.workspace.noThreads")}
              </p>
            )}
            {!threads.isError &&
              threads.data?.threads?.map((thread) => (
                <Button
                  aria-current={thread.id === threadId ? "true" : undefined}
                  className="h-9 w-full justify-start gap-2"
                  disabled={submit.isPending}
                  key={thread.id}
                  onClick={() => openThread(thread.id)}
                  title={thread.title}
                  variant={thread.id === threadId ? "secondary" : "ghost"}
                >
                  <MessageSquareIcon aria-hidden className="shrink-0" />
                  <span className="truncate">{thread.title}</span>
                </Button>
              ))}
          </TabsContent>
          <TabsContent className="min-h-0 overflow-auto p-2" value="memory">
            <WorkspaceMemory workspaceId={workspaceId} />
          </TabsContent>
          <TabsContent className="min-h-0 overflow-auto p-2" value="jobs">
            {turns.length === 0 && (
              <p className="p-2 text-muted-foreground text-sm">
                {t("agentos.workspace.noJobs")}
              </p>
            )}
            {[...turns].reverse().map((turn) => (
              <Button
                className="h-auto w-full flex-col items-start gap-0.5 px-2 py-2"
                key={turn.id}
                onClick={() =>
                  document
                    .getElementById(`javis-turn-${turn.id}`)
                    ?.scrollIntoView()
                }
                variant="ghost"
              >
                <span className="w-full truncate text-start">
                  {turn.request}
                </span>
                <span className="text-muted-foreground text-xs">
                  {t(taskStatusKey[turn.status])}
                </span>
              </Button>
            ))}
          </TabsContent>
        </Tabs>
      </aside>
    </div>
  )
}
