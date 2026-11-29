import { z } from "zod"
import { workspaceAuthorizedMidddleware } from "@/middlewares/auth"
import { authorizedAPI } from "@/orpc"
import { readPilotSource, runPilotOperation } from "../lib/run-operation"
import { pilotInput, pilotSourceInput, pilotView } from "../schema"

// This operation delegates a signed-in member's Inbox access and approval.
// Workspace API tokens cannot authorize those personal actions.
export const agentosAPI = {
  interact: authorizedAPI
    .route({
      method: "POST",
      path: "/workspaces/{workspaceId}/agentos",
      summary: "Operate the internal Inbox assistant",
    })
    .input(pilotInput)
    .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
    .output(pilotView)
    .handler(
      async ({ input, context }) =>
        await runPilotOperation(input, {
          userId: context.user.id,
          isSupportSession: context.isSupportSession ?? false,
        }),
    ),
  source: authorizedAPI
    .route({
      method: "GET",
      path: "/workspaces/{workspaceId}/agentos/sources/{messageId}",
      summary: "Read a cited Inbox message",
    })
    .input(pilotSourceInput)
    .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
    .output(
      z.object({ id: z.string(), text: z.string(), createdAt: z.string() }),
    )
    .handler(({ input, context }) =>
      readPilotSource(input, {
        userId: context.user.id,
        isSupportSession: context.isSupportSession ?? false,
      }),
    ),
}
