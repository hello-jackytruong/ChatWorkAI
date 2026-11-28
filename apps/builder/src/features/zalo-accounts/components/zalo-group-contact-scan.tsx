"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslations } from "next-intl"
import { useRef, useState } from "react"
import {
  controlGroupContactScanAction,
  getGroupContactScanAction,
  startGroupContactScanAction,
} from "../actions/group-contact-scan.action"

export function ZaloGroupContactScan({
  workspaceId,
  accountId,
  groupId,
}: {
  workspaceId: string
  accountId: string
  groupId: string
}) {
  const t = useTranslations("zaloAccount.groupManagement")
  const actions = useTranslations("actions")
  const client = useQueryClient()
  const [offset, setOffset] = useState(0)
  const pendingId = useRef<string | null>(null)
  const key = ["zalo-group-contact-scan", workspaceId, accountId] as const
  const query = useQuery({
    queryKey: [...key, offset],
    queryFn: async () => {
      const result = await getGroupContactScanAction(workspaceId, accountId, {
        offset,
      })
      if (!result?.data) {
        throw new Error("Could not load Zalo scan")
      }
      return result.data
    },
    refetchInterval: ({ state }) =>
      state.data?.scan?.status === "running" ? 3000 : false,
    retry: false,
  })
  const scan = query.data?.scan
  const own = scan?.groupId === groupId ? scan : undefined
  const change = useMutation({
    mutationFn: async (action: "start" | "cancel" | "resume") => {
      let result:
        | Awaited<ReturnType<typeof startGroupContactScanAction>>
        | undefined
      if (action === "start") {
        const runId = pendingId.current ?? crypto.randomUUID()
        pendingId.current = runId
        result = await startGroupContactScanAction(workspaceId, accountId, {
          groupId,
          runId,
        })
      } else if (own) {
        result = await controlGroupContactScanAction(workspaceId, accountId, {
          runId: own.runId,
          action,
        })
      }
      if (!result?.data) {
        throw new Error("Could not update Zalo scan")
      }
    },
    onSuccess: async () => {
      pendingId.current = null
      setOffset(0)
      await client.invalidateQueries({ queryKey: key })
    },
  })
  return (
    <section className="space-y-2 rounded-md border p-3">
      <h4 className="font-medium">{t("scanTitle")}</h4>
      {query.isError && (
        <Button onClick={() => query.refetch()} size="sm">
          {actions("retry")}
        </Button>
      )}
      {change.isError && <p role="alert">{t("outcome.unknown")}</p>}
      {scan?.status !== "running" && (
        <Button
          disabled={query.isPending || change.isPending}
          onClick={() => change.mutate("start")}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("scanStart")}
        </Button>
      )}
      {own && (
        <>
          <p role="status">
            {t("scanStatus", {
              status: t(`scanStates.${own.status}`),
              count: own.count,
            })}
          </p>
          {own.status === "running" && (
            <Button
              disabled={change.isPending}
              onClick={() => change.mutate("cancel")}
              size="sm"
              type="button"
            >
              {actions("cancel")}
            </Button>
          )}
          {(own.status === "cancelled" || own.status === "failed") && (
            <Button
              disabled={change.isPending}
              onClick={() => change.mutate("resume")}
              size="sm"
              type="button"
            >
              {actions("continue")}
            </Button>
          )}
          <ul className="max-h-48 overflow-y-auto text-sm">
            {own.candidates.map((candidate) => (
              <li key={candidate.uid}>{candidate.name ?? candidate.uid}</li>
            ))}
          </ul>
          {offset > 0 && (
            <Button
              onClick={() => setOffset(Math.max(0, offset - 50))}
              size="sm"
              type="button"
              variant="ghost"
            >
              {actions("back")}
            </Button>
          )}
          {own.nextOffset !== undefined && (
            <Button
              onClick={() => setOffset(own.nextOffset ?? 0)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {actions("continue")}
            </Button>
          )}
        </>
      )}
    </section>
  )
}
