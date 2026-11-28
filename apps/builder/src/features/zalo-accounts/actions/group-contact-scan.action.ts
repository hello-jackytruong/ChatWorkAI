"use server"

import { zaloAccountGroupContactScanService } from "@chatbotx.io/business/zalo-account/group-contact-scan"
import { workspaceIdAndIdRequestParams } from "@/features/common/schema"
import { requireWorkspacePermission } from "@/lib/auth/require-workspace-permission"
import { workspaceActionClient } from "@/lib/safe-action"
import {
  groupScanControl,
  groupScanRead,
  groupScanStart,
} from "../schema/group-contact-scan"

const account = workspaceActionClient.bindArgsSchemas(
  workspaceIdAndIdRequestParams,
)

export const getGroupContactScanAction = account
  .inputSchema(groupScanRead)
  .action(
    async ({ bindArgsParsedInputs: [workspaceId, accountId], parsedInput }) => {
      await requireWorkspacePermission(workspaceId, "superAdmin")
      return {
        scan: await zaloAccountGroupContactScanService.get({
          workspaceId,
          accountId,
          ...parsedInput,
        }),
      }
    },
  )

export const startGroupContactScanAction = account
  .inputSchema(groupScanStart)
  .action(
    async ({ bindArgsParsedInputs: [workspaceId, accountId], parsedInput }) => {
      await requireWorkspacePermission(workspaceId, "superAdmin")
      return await zaloAccountGroupContactScanService.start({
        workspaceId,
        accountId,
        ...parsedInput,
      })
    },
  )

export const controlGroupContactScanAction = account
  .inputSchema(groupScanControl)
  .action(
    async ({ bindArgsParsedInputs: [workspaceId, accountId], parsedInput }) => {
      await requireWorkspacePermission(workspaceId, "superAdmin")
      return await zaloAccountGroupContactScanService.control({
        workspaceId,
        accountId,
        ...parsedInput,
      })
    },
  )
