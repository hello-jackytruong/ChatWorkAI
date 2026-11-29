"use server"

import { aiAgentService } from "@chatbotx.io/business"
import { zodBigintAsString } from "@chatbotx.io/utils"
import { updateAIAgentRequest } from "@/features/ai-agents/schema/action"
import { workspaceActionClient } from "@/lib/safe-action"
import { assertJavisSendSettingAccess } from "../lib/javis-admin-access"

export const updateAIAgentAction = workspaceActionClient
  .bindArgsSchemas([zodBigintAsString(), zodBigintAsString()])
  .inputSchema(updateAIAgentRequest)
  .action(async (props) => {
    const {
      bindArgsParsedInputs: [workspaceId, id],
      parsedInput,
    } = props

    assertJavisSendSettingAccess(
      parsedInput.javisMcpGroups ?? parsedInput.javisCanSend,
      props.ctx,
    )

    return await aiAgentService.updateAIAgent({ workspaceId, id }, parsedInput)
  })
