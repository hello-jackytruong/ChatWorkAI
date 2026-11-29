import { ORPCError } from "@orpc/server"
import { z } from "zod"
import { workspaceAuthorizedMidddleware } from "@/middlewares/auth"
import { authorizedAPI } from "@/orpc"
import { readPilotSource, runPilotOperation } from "../lib/run-operation"
import { approveWorkspaceMcpWrite } from "../lib/workspace-mcp-approval"
import { runWorkspaceAssistant } from "../lib/workspace-operation"
import { pilotInput, pilotSourceInput, pilotView } from "../schema"
import {
  workspaceAssistantInput,
  workspaceAssistantView,
  workspaceMcpApprovalInput,
} from "../workspace-schema"

// This operation delegates a signed-in member's Inbox access and approval.
// Workspace API tokens cannot authorize those personal actions.
export const agentosAPI = {
  // Workspace tokens cannot open or impersonate a member's private Javis threads.
  workspace: authorizedAPI
    .route({
      method: "POST",
      path: "/workspaces/{workspaceId}/javis",
      summary: "Work in the signed-in member's private Javis threads",
    })
    .input(workspaceAssistantInput)
    .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
    .output(workspaceAssistantView)
    .handler(({ input, context }) =>
      runWorkspaceAssistant(input, {
        userId: context.user.id,
        isSupportSession: context.isSupportSession ?? false,
      }),
    ),
  approveWorkspaceWrite: authorizedAPI
    .route({
      method: "POST",
      path: "/workspaces/{workspaceId}/javis/approve",
      summary:
        "Approve or cancel the signed-in member's pending workspace change",
    })
    .input(workspaceMcpApprovalInput)
    .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
    .output(
      z.object({
        status: z.enum([
          "succeeded",
          "queued",
          "failed",
          "unknown",
          "canceled",
        ]),
      }),
    )
    .handler(({ input, context }) =>
      approveWorkspaceMcpWrite(input, {
        userId: context.user.id,
        isSupportSession: context.isSupportSession ?? false,
      }),
    ),
  interact: authorizedAPI
    .route({
      method: "POST",
      path: "/workspaces/{workspaceId}/agentos",
      summary: "Operate the internal Inbox assistant",
    })
    .input(pilotInput)
    .use(workspaceAuthorizedMidddleware, (input) => input.workspaceId)
    .output(pilotView)
    .handler(({ input, context }) => {
      // Existing runs can be inspected or rejected after the Inbox entry is retired.
      if (input.action === "chat" || input.action === "approve") {
        throw new ORPCError("NOT_FOUND")
      }
      return runPilotOperation(input, {
        userId: context.user.id,
        isSupportSession: context.isSupportSession ?? false,
      })
    }),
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
