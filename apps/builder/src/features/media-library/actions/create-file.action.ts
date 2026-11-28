"use server"

import { mediaLibraryService } from "@chatbotx.io/business"
import { workspaceIdrequestParams } from "@/features/common/schema"
import {
  assertConversationAccessForCaller,
  conversationScopeForCaller,
} from "@/lib/public-api/member-scope"
import { workspaceActionClient } from "@/lib/safe-action"
import { createFileInputSchema } from "../schema"
import { saveZaloImagesRequest } from "../schema/zalo-images"

export const createMediaLibraryFileAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdrequestParams)
  .inputSchema(createFileInputSchema)
  .action(async ({ bindArgsParsedInputs, parsedInput }) => {
    const [workspaceId] = bindArgsParsedInputs
    return await mediaLibraryService.createFile({ ...parsedInput, workspaceId })
  })

export const saveZaloImagesToMediaLibraryAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdrequestParams)
  .inputSchema(saveZaloImagesRequest)
  .action(async ({ bindArgsParsedInputs: [workspaceId], parsedInput, ctx }) => {
    const caller = {
      workspace: ctx.workspace,
      member: ctx.workspaceMember,
      user: ctx.user,
    }
    await assertConversationAccessForCaller(caller, parsedInput.conversationId)
    return await mediaLibraryService.saveZaloImages({
      ...parsedInput,
      workspaceId,
      scope: await conversationScopeForCaller(caller),
    })
  })
