"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import { Textarea } from "@chatbotx.io/ui/components/ui/textarea"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useFormatter, useTranslations } from "next-intl"
import { useState } from "react"
import { client } from "@/lib/orpc/orpc"

export function memoryQueryKey(workspaceId: string) {
  return ["javis", workspaceId, "memory"] as const
}

type Change =
  | { action: "edit-memory"; memoryId: string; value: string }
  | { action: "forget-memory"; memoryId: string }

export function WorkspaceMemory({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations()
  const format = useFormatter()
  const cache = useQueryClient()
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const key = memoryQueryKey(workspaceId)
  const memory = useQuery({
    queryKey: key,
    gcTime: 0,
    queryFn: () =>
      client.agentosAPI.workspace({ action: "memory", workspaceId }),
  })
  const change = useMutation({
    mutationFn: (input: Change) =>
      client.agentosAPI.workspace({ workspaceId, ...input }),
    onSuccess: (result) => {
      cache.setQueryData(key, result)
      setEditing(null)
      setDraft("")
    },
    onSettled: () => cache.invalidateQueries({ queryKey: key }),
  })
  return (
    <div className="space-y-2 text-sm">
      <p className="p-2 text-muted-foreground">
        {t("agentos.workspace.memoryHint")}
      </p>
      {memory.isPending && <p role="status">{t("actions.loading")}</p>}
      {memory.isSuccess && memory.data.memories?.length === 0 && (
        <p className="px-2" role="status">
          {t("agentos.workspace.memoryEmpty")}
        </p>
      )}
      {(change.isError || memory.isError) && (
        <p className="text-destructive" role="alert">
          {t("agentos.workspace.memoryError")}
        </p>
      )}
      {memory.data?.memories?.map((item) => (
        <div className="space-y-2 rounded-md border p-2" key={item.id}>
          {editing === item.id ? (
            <Textarea
              aria-label={t("agentos.workspace.memory")}
              maxLength={320}
              onChange={(event) => setDraft(event.target.value)}
              value={draft}
            />
          ) : (
            <p className="whitespace-pre-wrap break-words">{item.value}</p>
          )}
          <p className="text-muted-foreground text-xs">
            <a
              className="underline"
              href={`?thread=${item.sourceThreadId}&turn=${item.sourceTurnId}#javis-turn-${item.sourceTurnId}`}
            >
              {t("agentos.workspace.memorySource")}
            </a>
            {" · "}
            <time dateTime={item.updatedAt}>
              {format.dateTime(new Date(item.updatedAt), {
                dateStyle: "short",
                timeStyle: "short",
              })}
            </time>
          </p>
          <div className="flex flex-wrap gap-1">
            {editing === item.id ? (
              <>
                <Button
                  disabled={change.isPending || !draft.trim()}
                  onClick={() =>
                    change.mutate({
                      action: "edit-memory",
                      memoryId: item.id,
                      value: draft.trim(),
                    })
                  }
                  size="sm"
                >
                  {t("actions.save")}
                </Button>
                <Button
                  disabled={change.isPending}
                  onClick={() => setEditing(null)}
                  size="sm"
                  variant="ghost"
                >
                  {t("actions.cancel")}
                </Button>
              </>
            ) : (
              <>
                <Button
                  disabled={change.isPending}
                  onClick={() => {
                    setEditing(item.id)
                    setDraft(item.value)
                  }}
                  size="sm"
                  variant="ghost"
                >
                  {t("actions.edit")}
                </Button>
                <Button
                  disabled={change.isPending}
                  onClick={() =>
                    change.mutate({
                      action: "forget-memory",
                      memoryId: item.id,
                    })
                  }
                  size="sm"
                  variant="ghost"
                >
                  {t("actions.delete")}
                </Button>
              </>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}
