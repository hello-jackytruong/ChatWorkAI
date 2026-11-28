"use server"

import { zaloAccountProxyService } from "@chatbotx.io/business/zalo-account/proxy"
import { workspaceIdAndIdRequestParams } from "@/features/common/schema"
import { requireWorkspacePermission } from "@/lib/auth/require-workspace-permission"
import { workspaceActionClient } from "@/lib/safe-action"
import { zaloProxyInput, zaloProxyResource } from "../schema/proxy"

export const getZaloAccountProxyAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdAndIdRequestParams)
  .action(async ({ bindArgsParsedInputs: [workspaceId, accountId] }) => {
    await requireWorkspacePermission(workspaceId, "superAdmin")
    return zaloProxyResource.parse(
      await zaloAccountProxyService.get({ workspaceId, accountId }),
    )
  })

export const updateZaloAccountProxyAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdAndIdRequestParams)
  .inputSchema(zaloProxyInput)
  .action(
    async ({ bindArgsParsedInputs: [workspaceId, accountId], parsedInput }) => {
      await requireWorkspacePermission(workspaceId, "superAdmin")
      return zaloProxyResource.parse(
        await zaloAccountProxyService.update({
          workspaceId,
          accountId,
          ...parsedInput,
        }),
      )
    },
  )
