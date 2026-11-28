import { zaloAccountDashboardService } from "@chatbotx.io/business/zalo-account"
import { possibleIdempotencyErrors } from "@/lib/orpc/orpc-error-helper"
import { workspaceTokenAuthAPIForScope } from "@/orpc"
import {
  zaloBulkOperationsInput,
  zaloBulkOperationsResource,
  zaloDashboardInput,
  zaloDashboardResource,
} from "../schema/dashboard"

const api = workspaceTokenAuthAPIForScope("channels")

export const zaloAccountDashboardOperations = {
  dashboard: api
    .route({
      method: "GET",
      path: "/v1/zalo-accounts/dashboard",
      summary: "Read Zalo account uptime and bulk operation usage",
      description:
        "Returns a page of accounts, recent activity and sampled 24-hour, 7-day and 30-day uptime. Follow nextCursor for additional accounts. Usage refers to the workspace bulk operation limits.",
      tags: ["Zalo Accounts"],
    })
    .input(zaloDashboardInput)
    .output(zaloDashboardResource)
    .handler(
      async ({ context, input }) =>
        await zaloAccountDashboardService.list({
          workspaceId: context.workspace.id,
          ...input,
        }),
    ),

  bulkOperations: api
    .route({
      method: "POST",
      path: "/v1/zalo-accounts/bulk-operations",
      summary: "Run bulk operations on selected Zalo accounts",
      description:
        "Returns an independent outcome for each submitted account. Reconnect queues a saved-session start. Friend sync processes one page and returns a cursor when more pages remain. Disable retains account configuration and stops messaging.",
      tags: ["Zalo Accounts"],
    })
    .input(zaloBulkOperationsInput)
    .errors(possibleIdempotencyErrors)
    .output(zaloBulkOperationsResource)
    .handler(
      async ({ context, input }) =>
        await zaloAccountDashboardService.bulk({
          ...input,
          workspaceId: context.workspace.id,
          ownerId: context.workspace.ownerId,
        }),
    ),
}
