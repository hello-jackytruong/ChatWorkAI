import { zaloAccountProxyService } from "@chatbotx.io/business/zalo-account/proxy"
import {
  possibleErrorsOnFindingResource,
  possibleErrorsOnMutatingResource,
  possibleIdempotencyErrors,
} from "@/lib/orpc/orpc-error-helper"
import { workspaceTokenAuthAPIForScope } from "@/orpc"
import {
  zaloProxyInput,
  zaloProxyResource,
  zaloProxyScope,
} from "../schema/proxy"

const api = workspaceTokenAuthAPIForScope("channels")
const path = "/v1/zalo-accounts/{accountId}/proxy"

export const zaloAccountProxyOperations = {
  getProxy: api
    .route({
      method: "GET",
      path,
      summary: "Get masked proxy settings for Zalo account",
      description:
        "Returns the proxy origin and whether it is configured. Credentials are always omitted.",
      tags: ["Zalo Accounts"],
    })
    .input(zaloProxyScope)
    .output(zaloProxyResource)
    .errors(possibleErrorsOnFindingResource)
    .handler(
      async ({ context, input }) =>
        await zaloAccountProxyService.get({
          ...input,
          workspaceId: context.workspace.id,
        }),
    ),

  updateProxy: api
    .route({
      method: "PUT",
      path,
      summary: "Update Zalo account proxy settings",
      description:
        "Applies to the selected account's next login, including QR reauthorization. A running connection keeps its current route until it reconnects.",
      tags: ["Zalo Accounts"],
    })
    .input(zaloProxyScope.extend(zaloProxyInput.shape))
    .output(zaloProxyResource)
    .errors({
      ...possibleErrorsOnFindingResource,
      ...possibleErrorsOnMutatingResource,
      ...possibleIdempotencyErrors,
    })
    .handler(
      async ({ context, input }) =>
        await zaloAccountProxyService.update({
          ...input,
          workspaceId: context.workspace.id,
        }),
    ),
}
