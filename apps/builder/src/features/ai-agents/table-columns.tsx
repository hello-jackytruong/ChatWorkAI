"use client"

import type { AIAgentModel } from "@chatbotx.io/database/types"
import { DataTableColumnHeader } from "@chatbotx.io/ui/components/data-table/data-table-column-header"
import { Badge } from "@chatbotx.io/ui/components/ui/badge"
import { Button } from "@chatbotx.io/ui/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@chatbotx.io/ui/components/ui/dropdown-menu"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@chatbotx.io/ui/components/ui/tooltip"
import type { ColumnDef, Row } from "@tanstack/react-table"
import { format } from "date-fns"
import {
  BrainIcon,
  EllipsisVerticalIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react"
import type { useTranslations } from "next-intl"
import type { Dispatch, SetStateAction } from "react"
import { LockBadge } from "@/features/templates/components/lock-badge"
import { UndeletableGuard } from "@/features/templates/components/lock-context"
import { javisOpenAIModel } from "./lib/javis-model"

export type AIAgentDataTableRowAction<TData> = {
  row: Row<TData>
  variant:
    | "update"
    | "delete"
    | "duplicate"
    | "rename"
    | "resend"
    | "enable"
    | "toggleDefault"
    | "botReplyDelay"
}

type GetAIAgentsColumnsProps = {
  manageJavis: boolean
  setRowAction: Dispatch<
    SetStateAction<AIAgentDataTableRowAction<AIAgentModel> | null>
  >
  t: ReturnType<typeof useTranslations>
}

export function getAIAgentsColumns({
  setRowAction,
  manageJavis,
  t,
}: GetAIAgentsColumnsProps): ColumnDef<AIAgentModel>[] {
  return [
    {
      accessorKey: "name",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title={t("fields.name.label")} />
      ),
      cell: ({ row }) => (
        <div className="flex max-w-100 items-center">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  className="max-w-100 truncate px-0"
                  onClick={() => setRowAction({ row, variant: "update" })}
                  variant="link"
                >
                  {row.original.name}
                </Button>
              }
            />
            <TooltipContent>
              <p>{row.original.name}</p>
            </TooltipContent>
          </Tooltip>
          <LockBadge resourceId={row.original.id} />
        </div>
      ),
      size: 300,
      enableSorting: true,
      enableHiding: false,
    },
    ...(manageJavis
      ? [
          {
            id: "javis",
            header: t("aiAgent.javisModel"),
            cell: ({ row }: { row: Row<AIAgentModel> }) => (
              <div className="grid gap-1 text-sm">
                <span>
                  {javisOpenAIModel(row.original.models) ??
                    t("agentos.modelRequired")}
                </span>
                <span className="text-muted-foreground">
                  {row.original.javisCanSend
                    ? t("aiAgent.approvalRequired")
                    : t("aiAgent.readOnly")}
                </span>
              </div>
            ),
            enableSorting: false,
          },
        ]
      : []),
    {
      accessorKey: "isDefault",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="" />
      ),
      cell: ({ row }) =>
        row.original.isDefault && (
          <Badge className="cursor-pointer">{t("aiAgent.defaultAgent")}</Badge>
        ),
      size: 150,
      enableSorting: false,
      enableHiding: false,
    },
    {
      accessorKey: "modified",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Modified" />
      ),
      cell: ({ row }) => (
        <div>
          {row?.original.updatedAt
            ? format(row?.original.updatedAt, "MM/dd/yyyy")
            : ""}
        </div>
      ),
      size: 50,
      enableSorting: false,
      enableHiding: false,
    },
    {
      id: "actions",
      header: t("actions.actions"),
      cell: ({ row }) => (
        <DropdownMenu>
          <DropdownMenuTrigger aria-label={t("actions.actions")}>
            <EllipsisVerticalIcon aria-hidden="true" className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            <DropdownMenuItem
              onClick={() => setRowAction({ row, variant: "toggleDefault" })}
            >
              <BrainIcon className="me-2" />
              {row.original.isDefault
                ? t("actions.unsetDefaultAgent")
                : t("actions.setAsDefaultAgent")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setRowAction({ row, variant: "botReplyDelay" })}
            >
              <PencilIcon className="me-2" />
              {t("fields.smartResponseDelaySeconds.label")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setRowAction({ row, variant: "update" })}
            >
              <PencilIcon className="me-2" />
              {t("actions.edit")}
            </DropdownMenuItem>
            <UndeletableGuard resourceId={row.original.id}>
              {(disabled) => (
                <DropdownMenuItem
                  className="text-destructive"
                  disabled={disabled}
                  onClick={() => setRowAction({ row, variant: "delete" })}
                >
                  <Trash2Icon className="me-2" />
                  {t("actions.delete")}
                </DropdownMenuItem>
              )}
            </UndeletableGuard>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
      size: 50,
      enableSorting: false,
      enableHiding: false,
    },
  ]
}
