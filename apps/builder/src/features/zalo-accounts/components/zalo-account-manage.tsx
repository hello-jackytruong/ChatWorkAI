"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import { Checkbox } from "@chatbotx.io/ui/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@chatbotx.io/ui/components/ui/dialog"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@chatbotx.io/ui/components/ui/table"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { PlusCircleIcon } from "lucide-react"
import { useRouter } from "next/navigation"
import { useLocale, useTranslations } from "next-intl"
import { useState } from "react"
import { toast } from "sonner"
import { DisconnectIntegrationDialog } from "@/features/common/components/disconnect-integration-dialog"
import { AddChannelButton } from "@/features/inboxes/components/add-channel-button"
import { InboxMarkReadOnOutboundSwitch } from "@/features/inboxes/components/inbox-mark-read-on-outbound-switch"
import { useInvalidateInboxes } from "@/features/inboxes/provider/inbox-hook"
import { orpc } from "@/lib/orpc/query"
import {
  getZaloDashboardAction,
  runZaloBulkOperationsAction,
} from "../actions/dashboard.action"
import { zaloAccountDashboardKey } from "../queries/dashboard-key"
import {
  useInvalidateZaloAccountOperations,
  type useZaloAccountOperations,
  zaloAccountOperationsKey,
} from "../queries/use-account-operations"
import {
  useZaloAccountStatus,
  useZaloAccountStatusUpdates,
  zaloAccountStatusKey,
} from "../queries/use-account-status"
import type { ZaloBulkOperations, ZaloDashboard } from "../schema/dashboard"
import type { ZaloAccountStatusResource } from "../schema/resource"
import { ZaloAccountConnect } from "./zalo-account-connect"
import { ZaloAccountContacts } from "./zalo-account-contacts"
import { ZaloAccountGroups } from "./zalo-account-groups"
import { ZaloAccountNativeLabels } from "./zalo-account-native-labels"
import { ZaloAccountNativeProfile } from "./zalo-account-native-profile"
import { ZaloAccountNativeReplies } from "./zalo-account-native-replies"
import { ZaloAccountProxy } from "./zalo-account-proxy"
import {
  ZaloAccountRuntimeDetails,
  ZaloAccountStatus,
} from "./zalo-account-status"
import { ZaloHistorySyncControls } from "./zalo-history-sync-controls"

type ManagedAccount = ZaloDashboard["data"][number]
type BulkOperation = "reconnect" | "syncFriends" | "disable"

const windows = { 24: "24h", 168: "7d", 720: "30d" } as const

function ZaloAccountDisconnect({
  connectionId,
  accountId,
  workspaceId,
}: {
  connectionId: string
  accountId: string
  workspaceId: string
}) {
  const t = useTranslations()
  const router = useRouter()
  const invalidateInboxes = useInvalidateInboxes()
  const invalidateOperations = useInvalidateZaloAccountOperations(
    workspaceId,
    accountId,
  )
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const disconnect = useMutation(
    orpc.connectionsAPI.disconnectConnectionAPI.mutationOptions({
      onSuccess: async (connection) => {
        const queryKey = zaloAccountOperationsKey(workspaceId, accountId)
        const statusKey = zaloAccountStatusKey(workspaceId, accountId)
        await Promise.all([
          queryClient.cancelQueries({ queryKey }),
          queryClient.cancelQueries({ queryKey: statusKey }),
        ])
        const disconnected = (
          status: ZaloAccountStatusResource,
        ): ZaloAccountStatusResource => ({
          ...status,
          status: connection.status,
          reason: connection.statusReason ?? null,
          gatewayAvailable: false,
          runtime: status.runtime
            ? {
                ...status.runtime,
                phase: "stopped",
                socketOpen: false,
                freshness: "unknown",
                requiresAction: false,
              }
            : null,
        })
        queryClient.setQueryData<ZaloAccountStatusResource>(
          statusKey,
          (data) => (data ? disconnected(data) : data),
        )
        queryClient.setQueryData<
          ReturnType<typeof useZaloAccountOperations>["data"]
        >(queryKey, (data) =>
          data
            ? {
                ...data,
                status: disconnected(data.status),
              }
            : data,
        )
        const dashboardKey = zaloAccountDashboardKey(workspaceId)
        await queryClient.cancelQueries({ queryKey: dashboardKey })
        queryClient.setQueriesData<ZaloDashboard>(
          { queryKey: dashboardKey },
          (data) =>
            data && {
              ...data,
              data: data.data.map((account) =>
                account.id === accountId
                  ? {
                      ...account,
                      status: connection.status,
                      gatewayAvailable: false,
                      socketOpen: false,
                    }
                  : account,
              ),
            },
        )
        setOpen(false)
        await Promise.all([
          invalidateInboxes(),
          invalidateOperations(),
          queryClient.invalidateQueries({
            queryKey: zaloAccountDashboardKey(workspaceId),
          }),
        ])
        router.refresh()
      },
      onError: (error) => toast.error(error.message),
    }),
  )
  return (
    <DisconnectIntegrationDialog
      featureLabel={t("fields.zaloAccount.label")}
      isPending={disconnect.isPending}
      onConfirm={() =>
        disconnect.mutateAsync({ workspaceId, id: connectionId })
      }
      onOpenChange={setOpen}
      open={open}
    />
  )
}

export function ZaloAccountManage({
  initialDashboard,
  canCreate,
  workspaceId,
}: {
  initialDashboard: ZaloDashboard
  canCreate: boolean
  workspaceId: string
}) {
  const t = useTranslations()
  const locale = useLocale()
  const queryClient = useQueryClient()
  const invalidateInboxes = useInvalidateInboxes()
  const [cursors, setCursors] = useState<string[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [confirmDisable, setConfirmDisable] = useState(false)
  const [outcomes, setOutcomes] = useState<ZaloBulkOperations["data"]>([])
  const afterId = cursors.at(-1)
  const dashboard = useQuery({
    queryKey: [...zaloAccountDashboardKey(workspaceId), afterId],
    queryFn: async () => {
      const result = await getZaloDashboardAction(workspaceId, { afterId })
      if (!result?.data) {
        throw new Error("Zalo account dashboard unavailable")
      }
      return result.data
    },
    initialData: afterId ? undefined : initialDashboard,
    staleTime: 30_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    retry: 1,
  })
  const accounts = dashboard.data?.data ?? []
  const usage = dashboard.data?.usage
  const bulk = useMutation({
    mutationFn: async (input: {
      operation: BulkOperation
      accountIds: string[]
      friendCursors?: Record<string, number>
    }) => {
      const result = await runZaloBulkOperationsAction(workspaceId, {
        ...input,
        commandId: crypto.randomUUID(),
      })
      if (!result?.data) {
        throw new Error("Zalo bulk operation unavailable")
      }
      return result.data
    },
    onSuccess: async (result, input) => {
      setOutcomes((previous) =>
        input.friendCursors
          ? previous.map(
              (entry) =>
                result.data.find(
                  ({ accountId }) => accountId === entry.accountId,
                ) ?? entry,
            )
          : result.data,
      )
      setSelected([])
      setConfirmDisable(false)
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: zaloAccountDashboardKey(workspaceId),
        }),
        invalidateInboxes(),
        ...result.data.flatMap(({ accountId }) => [
          queryClient.invalidateQueries({
            queryKey: zaloAccountStatusKey(workspaceId, accountId),
          }),
          queryClient.invalidateQueries({
            queryKey: zaloAccountOperationsKey(workspaceId, accountId),
          }),
        ]),
      ])
    },
    onError: () => toast.error(t("zaloAccount.dashboard.bulkError")),
  })
  const resultNames = new Map(
    accounts.map((account) => [account.id, account.name]),
  )
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  })
  useZaloAccountStatusUpdates(workspaceId)
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={!selected.length || bulk.isPending}
            onClick={() =>
              bulk.mutate({ operation: "reconnect", accountIds: selected })
            }
            size="sm"
            variant="outline"
          >
            {t("zaloAccount.dashboard.reconnect")}
          </Button>
          <Button
            disabled={!selected.length || bulk.isPending}
            onClick={() =>
              bulk.mutate({ operation: "syncFriends", accountIds: selected })
            }
            size="sm"
            variant="outline"
          >
            {t("zaloAccount.dashboard.syncFriends")}
          </Button>
          <Button
            disabled={!selected.length || bulk.isPending}
            onClick={() => setConfirmDisable(true)}
            size="sm"
            variant="outline"
          >
            {t("zaloAccount.dashboard.disable")}
          </Button>
        </div>
        <AddChannelButton
          canCreate={canCreate}
          label={t("fields.zaloAccount.label")}
          render={
            <ZaloAccountConnect workspaceId={workspaceId}>
              <Button size="sm" variant="secondary">
                <PlusCircleIcon className="size-4" />
                {t("actions.addFeature", {
                  feature: t("fields.zaloAccount.label"),
                })}
              </Button>
            </ZaloAccountConnect>
          }
        />
      </div>
      <p className="text-muted-foreground text-sm">
        {usage &&
          t("zaloAccount.dashboard.usage", {
            burstUsed: usage.burst.used ?? "—",
            burstLimit: usage.burst.limit,
            dailyUsed: usage.daily.used ?? "—",
            dailyLimit: usage.daily.limit,
          })}
      </p>
      {outcomes.length > 0 && (
        <ul aria-live="polite" className="rounded-md border p-3 text-sm">
          {outcomes.map(({ accountId, status, nextCursor }) => (
            <li key={accountId}>
              {resultNames.get(accountId) ?? accountId} ·{" "}
              {t(`zaloAccount.dashboard.outcomes.${status}`)}
              {status === "incomplete" && nextCursor !== undefined && (
                <Button
                  disabled={bulk.isPending}
                  onClick={() =>
                    bulk.mutate({
                      operation: "syncFriends",
                      accountIds: [accountId],
                      friendCursors: { [accountId]: nextCursor },
                    })
                  }
                  size="sm"
                  variant="link"
                >
                  {t("zaloAccount.dashboard.resumeFriends")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10" />
              <TableHead>{t("fields.name.label")}</TableHead>
              <TableHead>{t("zaloAccount.connectionStatus")}</TableHead>
              <TableHead>{t("zaloAccount.dashboard.uptime")}</TableHead>
              <TableHead>{t("zaloAccount.dashboard.recentActivity")}</TableHead>
              <TableHead className="w-32" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {accounts.map((account) => (
              <ZaloAccountRow
                account={account}
                checked={selected.includes(account.id)}
                key={account.id}
                onCheckedChange={(checked) =>
                  setSelected((ids) =>
                    checked
                      ? [...ids, account.id]
                      : ids.filter((id) => id !== account.id),
                  )
                }
                percent={percent}
                selectionDisabled={
                  bulk.isPending ||
                  (selected.length === 10 && !selected.includes(account.id))
                }
                workspaceId={workspaceId}
              />
            ))}
            {accounts.length === 0 && (
              <TableRow>
                <TableCell colSpan={6}>
                  {dashboard.isPending
                    ? t("zaloAccount.dashboard.loading")
                    : t(
                        dashboard.isError
                          ? "zaloAccount.statusUnavailable"
                          : "messages.noData",
                      )}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <div className="flex justify-end gap-2">
        <Button
          disabled={!cursors.length || bulk.isPending}
          onClick={() => {
            setCursors(cursors.slice(0, -1))
            setSelected([])
          }}
          size="sm"
          variant="outline"
        >
          {t("zaloAccount.dashboard.previous")}
        </Button>
        <Button
          disabled={!dashboard.data?.nextCursor || bulk.isPending}
          onClick={() => {
            if (dashboard.data?.nextCursor) {
              setCursors([...cursors, dashboard.data.nextCursor])
              setSelected([])
            }
          }}
          size="sm"
          variant="outline"
        >
          {t("actions.next")}
        </Button>
      </div>
      <Dialog onOpenChange={setConfirmDisable} open={confirmDisable}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("zaloAccount.dashboard.confirmDisable", {
                count: selected.length,
              })}
            </DialogTitle>
          </DialogHeader>
          <Button
            disabled={!selected.length || bulk.isPending}
            onClick={() =>
              bulk.mutate({ operation: "disable", accountIds: selected })
            }
            variant="destructive"
          >
            {t("zaloAccount.dashboard.disable")}
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ZaloAccountRow({
  account,
  checked,
  onCheckedChange,
  selectionDisabled,
  percent,
  workspaceId,
}: {
  account: ManagedAccount
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  selectionDisabled: boolean
  percent: Intl.NumberFormat
  workspaceId: string
}) {
  const t = useTranslations()
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  return (
    <TableRow>
      <TableCell>
        <Checkbox
          aria-label={t("zaloAccount.dashboard.select", { name: account.name })}
          checked={checked}
          disabled={selectionDisabled}
          onCheckedChange={(value) => onCheckedChange(value === true)}
        />
      </TableCell>
      <TableCell>{account.name}</TableCell>
      <TableCell>
        <ZaloAccountStatus
          gatewayAvailable={account.gatewayAvailable}
          socketOpen={account.socketOpen}
          status={account.status}
          unavailable={
            !account.gatewayAvailable && account.status === "connected"
          }
        />
      </TableCell>
      <TableCell>
        {account.uptime.map(({ hours, openMs, closedMs, unknownMs }) => {
          const observedMs = openMs + closedMs
          return (
            <div className="whitespace-nowrap text-xs" key={hours}>
              {windows[hours]} ·{" "}
              {observedMs ? percent.format(openMs / observedMs) : "—"} ·{" "}
              {t("zaloAccount.dashboard.unknown", {
                percent: percent.format(unknownMs / (hours * 3_600_000)),
              })}
            </div>
          )
        })}
      </TableCell>
      <TableCell>
        {account.recentActivityAt ? (
          <time dateTime={account.recentActivityAt}>
            {new Date(account.recentActivityAt).toLocaleString(locale)}
          </time>
        ) : (
          "—"
        )}
      </TableCell>
      <TableCell className="text-end">
        <Dialog onOpenChange={setOpen} open={open}>
          <DialogTrigger
            render={
              <Button size="sm" variant="secondary">
                {t("zaloAccount.configure")}
              </Button>
            }
          />
          <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-6xl">
            <DialogHeader>
              <DialogTitle>{account.name}</DialogTitle>
            </DialogHeader>
            {open && (
              <ZaloAccountDetails account={account} workspaceId={workspaceId} />
            )}
          </DialogContent>
        </Dialog>
      </TableCell>
    </TableRow>
  )
}

function ZaloAccountDetails({
  account,
  workspaceId,
}: {
  account: ManagedAccount
  workspaceId: string
}) {
  const t = useTranslations()
  const query = useZaloAccountStatus(workspaceId, account.id)
  const status = query.data
  const connectionStatus = status?.status ?? account.status
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ZaloAccountStatus
          gatewayAvailable={
            status?.gatewayAvailable ?? account.gatewayAvailable
          }
          socketOpen={status ? status.runtime?.socketOpen : account.socketOpen}
          status={connectionStatus}
          unavailable={query.isError && connectionStatus === "connected"}
        />
        <div className="flex gap-2">
          <ZaloAccountConnect
            connectionId={account.connectionId}
            workspaceId={workspaceId}
          >
            <Button size="sm" variant="secondary">
              {t("channels.tokenRefreshErrorDialog.cta")}
            </Button>
          </ZaloAccountConnect>
          {connectionStatus !== "disconnected" && (
            <ZaloAccountDisconnect
              accountId={account.id}
              connectionId={account.connectionId}
              workspaceId={workspaceId}
            />
          )}
        </div>
      </div>
      <ZaloAccountRuntimeDetails status={status} />
      <ZaloAccountProxy accountId={account.id} workspaceId={workspaceId} />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span>{t("inboxes.markReadOnOutbound.label")}</span>
        <InboxMarkReadOnOutboundSwitch
          inboxId={account.inboxId}
          workspaceId={workspaceId}
        />
      </div>
      <ZaloAccountNativeProfile
        accountId={account.id}
        workspaceId={workspaceId}
      />
      <ZaloHistorySyncControls
        accountId={account.id}
        workspaceId={workspaceId}
      />
      <ZaloAccountContacts accountId={account.id} workspaceId={workspaceId} />
      <ZaloAccountNativeLabels
        accountId={account.id}
        workspaceId={workspaceId}
      />
      <ZaloAccountNativeReplies
        accountId={account.id}
        workspaceId={workspaceId}
      />
      <ZaloAccountGroups
        accountId={account.id}
        accountName={account.name}
        groupMessagingEnabled={account.groupMessagingEnabled}
        groups={[]}
        workspaceId={workspaceId}
      />
    </>
  )
}
