"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import { Input } from "@chatbotx.io/ui/components/ui/input"
import { Label } from "@chatbotx.io/ui/components/ui/label"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslations } from "next-intl"
import { useId, useState } from "react"
import { toast } from "sonner"
import {
  getZaloAccountProxyAction,
  updateZaloAccountProxyAction,
} from "../actions/proxy.action"

export function ZaloAccountProxy({
  workspaceId,
  accountId,
}: {
  workspaceId: string
  accountId: string
}) {
  const t = useTranslations()
  const id = useId()
  const queryClient = useQueryClient()
  const queryKey = ["zalo-account-proxy", workspaceId, accountId]
  const [proxyUrl, setProxyUrl] = useState("")
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const result = await getZaloAccountProxyAction(workspaceId, accountId)
      if (!result?.data) {
        throw new Error("Zalo proxy settings unavailable")
      }
      return result.data
    },
  })
  const update = useMutation({
    mutationFn: async (value: string | null) => {
      const result = await updateZaloAccountProxyAction(
        workspaceId,
        accountId,
        {
          proxyUrl: value,
        },
      )
      if (!result?.data) {
        throw new Error("Zalo proxy update failed")
      }
      return result.data
    },
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData(queryKey, result)
      setProxyUrl("")
      toast.success(t("zaloAccount.dashboard.proxySaved"))
    },
    onError: () => toast.error(t("zaloAccount.dashboard.proxyError")),
  })
  return (
    <form
      className="space-y-2 rounded-md border p-3"
      onSubmit={(event) => {
        event.preventDefault()
        update.mutate(proxyUrl.trim())
      }}
    >
      <Label htmlFor={id}>{t("zaloAccount.dashboard.proxyUrl")}</Label>
      <p className="text-muted-foreground text-sm">
        {query.data?.origin ??
          (query.isError
            ? t("zaloAccount.statusUnavailable")
            : t("zaloAccount.dashboard.proxyAppliesOnLogin"))}
      </p>
      {query.data?.origin && (
        <p className="text-muted-foreground text-sm">
          {t("zaloAccount.dashboard.proxyAppliesOnLogin")}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Input
          autoComplete="off"
          className="max-w-lg"
          disabled={update.isPending}
          id={id}
          maxLength={2048}
          onChange={(event) => setProxyUrl(event.currentTarget.value)}
          type="password"
          value={proxyUrl}
        />
        <Button
          disabled={!proxyUrl.trim() || update.isPending}
          size="sm"
          type="submit"
        >
          {t("zaloAccount.dashboard.saveProxy")}
        </Button>
        {query.data?.configured && (
          <Button
            disabled={update.isPending}
            onClick={() => update.mutate(null)}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("zaloAccount.dashboard.clearProxy")}
          </Button>
        )}
      </div>
    </form>
  )
}
