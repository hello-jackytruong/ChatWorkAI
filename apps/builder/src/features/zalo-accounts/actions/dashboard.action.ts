"use server"

import { zaloAccountDashboardService } from "@chatbotx.io/business/zalo-account"
import { workspaceIdrequestParams } from "@/features/common/schema"
import { requireWorkspacePermission } from "@/lib/auth/require-workspace-permission"
import { workspaceActionClient } from "@/lib/safe-action"
import {
  zaloBulkOperationsInput,
  zaloBulkOperationsResource,
  zaloDashboardInput,
  zaloDashboardResource,
} from "../schema/dashboard"

export const getZaloDashboardAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdrequestParams)
  .inputSchema(zaloDashboardInput)
  .action(async ({ bindArgsParsedInputs: [workspaceId], parsedInput }) => {
    await requireWorkspacePermission(workspaceId, "superAdmin")
    return zaloDashboardResource.parse(
      await zaloAccountDashboardService.list({
        workspaceId,
        ...parsedInput,
      }),
    )
  })

export const runZaloBulkOperationsAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdrequestParams)
  .inputSchema(zaloBulkOperationsInput)
  .action(async ({ bindArgsParsedInputs: [workspaceId], ctx, parsedInput }) => {
    await requireWorkspacePermission(workspaceId, "superAdmin")
    return zaloBulkOperationsResource.parse(
      await zaloAccountDashboardService.bulk({
        workspaceId,
        ownerId: ctx.workspace.ownerId,
        ...parsedInput,
      }),
    )
  })
