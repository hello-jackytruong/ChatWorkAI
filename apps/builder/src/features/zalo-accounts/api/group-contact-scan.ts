import { notFoundException } from "@chatbotx.io/business/errors"
import { hasWorkspacePermission } from "@chatbotx.io/business/workspace-member/permissions"
import { zaloAccountGroupContactScanService } from "@chatbotx.io/business/zalo-account/group-contact-scan"
import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import { mcpSpec } from "@/lib/orpc/mcp-annotations"
import {
  possibleErrorsOnFindingResource,
  possibleIdempotencyErrors,
} from "@/lib/orpc/orpc-error-helper"
import type { MemberScopeContext } from "@/lib/public-api/member-scope"
import { workspaceTokenAuthAPIForScope } from "@/orpc"
import {
  groupScanControl,
  groupScanRead,
  groupScanResult,
  groupScanStart,
} from "../schema/group-contact-scan"

const api = workspaceTokenAuthAPIForScope("channels")
const path = "/v1/zalo-accounts/{accountId}/group-contact-scan"
const accountId = zodBigintAsString().describe("Personal Zalo account ID")
const tags = ["Zalo Accounts"]

function workspace(context: MemberScopeContext) {
  if (
    context.member &&
    !hasWorkspacePermission(context.member.permissions, "superAdmin")
  ) {
    throw notFoundException("Zalo contact scan is unavailable")
  }
  return context.workspace.id
}

export const zaloAccountGroupContactScanOperations = {
  getGroupContactScan: api
    .route({
      method: "GET",
      path,
      summary: "Read Zalo group contact scan progress",
      description:
        "Returns the latest account-scoped scan and one page of discovered group members.",
      tags,
    })
    .input(groupScanRead.extend({ accountId }))
    .output(z.strictObject({ scan: groupScanResult.nullable() }))
    .errors(possibleErrorsOnFindingResource)
    .handler(async ({ context, input }) => ({
      scan: await zaloAccountGroupContactScanService.get({
        ...input,
        workspaceId: workspace(context),
      }),
    })),
  startGroupContactScan: api
    .route({
      method: "POST",
      path,
      summary: "Start Zalo group contact scan",
      description:
        "Queues a bounded roster scan for the selected group and stable scan ID.",
      tags,
      spec: mcpSpec({ hitlPolicy: "confirm_diff", idempotentHint: true }),
    })
    .input(groupScanStart.extend({ accountId }))
    .output(groupScanResult)
    .errors({
      ...possibleErrorsOnFindingResource,
      ...possibleIdempotencyErrors,
    })
    .handler(async ({ context, input }) =>
      zaloAccountGroupContactScanService.start({
        ...input,
        workspaceId: workspace(context),
      }),
    ),
  controlGroupContactScan: api
    .route({
      method: "POST",
      path: `${path}/control`,
      summary: "Cancel or resume Zalo group contact scan",
      description:
        "Changes the retained scan state and preserves candidates collected so far.",
      tags,
      spec: mcpSpec({ hitlPolicy: "confirm_diff", idempotentHint: true }),
    })
    .input(groupScanControl.extend({ accountId }))
    .output(groupScanResult)
    .errors({
      ...possibleErrorsOnFindingResource,
      ...possibleIdempotencyErrors,
    })
    .handler(async ({ context, input }) =>
      zaloAccountGroupContactScanService.control({
        ...input,
        workspaceId: workspace(context),
      }),
    ),
}
