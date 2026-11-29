"use server"

import { aiAgentService } from "@chatbotx.io/business"
import { hasWorkspacePermission } from "@chatbotx.io/business/workspace-member/permissions"
import {
  isZaloAccountRichSendEnabled,
  zaloAccountGroupReadService,
  zaloAccountGroupService,
  zaloAccountGroupTagService,
  zaloAccountLabelService,
  zaloAccountService,
} from "@chatbotx.io/business/zalo-account"
import { zodBigintAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import { workspaceIdAndIdRequestParams } from "@/features/common/schema"
import { requireContactsAccess } from "@/lib/auth/require-workspace-permission"
import { conversationScopeForCaller } from "@/lib/public-api/member-scope"
import { workspaceActionClient } from "@/lib/safe-action"
import { withZaloGroupResources } from "../lib/to-resource"
import {
  zaloAccountGroupInboxMembersInput,
  zaloAccountGroupInboxPinnedMessagesInput,
  zaloAccountGroupSenderIdentitiesInput,
} from "../schema/group-members"
import { zaloAccountGroupResource } from "../schema/resource"

export const getZaloGroupInboxAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdAndIdRequestParams)
  .inputSchema(z.object({ groupId: zodBigintAsString() }))
  .action(
    async ({
      bindArgsParsedInputs: [workspaceId, accountId],
      ctx,
      parsedInput,
    }) => {
      const scope = await requireContactsAccess(workspaceId)
      const memberScope = await conversationScopeForCaller({
        workspace: ctx.workspace,
        member: ctx.workspaceMember,
      })
      const stored = await zaloAccountGroupService.requireInboxAccess({
        workspaceId,
        accountId,
        id: parsedInput.groupId,
        ...scope,
        ...(memberScope?.chatScope === "assigned" && {
          restrictToTeamIds: memberScope.teamIds,
        }),
      })
      const [aiMode, agent] = await Promise.all([
        zaloAccountGroupService.getAiMode(stored),
        aiAgentService.findDefault(workspaceId),
      ])
      const resource = zaloAccountGroupResource.parse({ ...stored, aiMode })
      const [projected] = await withZaloGroupResources(workspaceId, [
        resource,
      ]).catch(() => [resource])
      const group = projected ?? resource
      const account = await zaloAccountService.status({
        workspaceId,
        accountId,
      })
      const tags = await zaloAccountGroupTagService.list({
        workspaceId,
        accountId,
        groupId: group.id,
      })
      return {
        group,
        role: group.accessible ? stored.nativeDetails?.role : undefined,
        rosterVersion: `${stored.policyEpoch}:${stored.providerVersion ?? ""}`,
        canManage: hasWorkspacePermission(
          ctx.workspaceMemberPermissions,
          "superAdmin",
        ),
        hasAiAgent: !!agent,
        richSendEnabled: isZaloAccountRichSendEnabled(accountId),
        status: account.status,
        gatewayAvailable: account.gatewayAvailable,
        canSend:
          account.status === "connected" &&
          account.gatewayAvailable &&
          account.groupMessagingEnabled &&
          group.accessible &&
          group.sendEnabled &&
          stored.nativeDetails?.capabilities?.sendMessages !== false,
        tags,
        nativeTagIds: await zaloAccountLabelService.listMappedTagIds({
          workspaceId,
          accountId,
          tagIds: tags.map((tag) => tag.id),
        }),
      }
    },
  )

export const listZaloGroupInboxMembersAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdAndIdRequestParams)
  .inputSchema(zaloAccountGroupInboxMembersInput)
  .action(
    async ({
      bindArgsParsedInputs: [workspaceId, accountId],
      ctx,
      parsedInput,
    }) =>
      zaloAccountGroupReadService.inboxMembers({
        ...parsedInput,
        workspaceId,
        accountId,
        memberScope: await conversationScopeForCaller({
          workspace: ctx.workspace,
          member: ctx.workspaceMember,
          user: ctx.user,
        }),
      }),
  )

export const listZaloGroupSenderIdentitiesAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdAndIdRequestParams)
  .inputSchema(zaloAccountGroupSenderIdentitiesInput)
  .action(
    async ({
      bindArgsParsedInputs: [workspaceId, accountId],
      ctx,
      parsedInput,
    }) =>
      zaloAccountGroupReadService.senderIdentities({
        ...parsedInput,
        workspaceId,
        accountId,
        memberScope: await conversationScopeForCaller({
          workspace: ctx.workspace,
          member: ctx.workspaceMember,
          user: ctx.user,
        }),
      }),
  )

export const listZaloGroupInboxPinnedMessagesAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdAndIdRequestParams)
  .inputSchema(zaloAccountGroupInboxPinnedMessagesInput)
  .action(
    async ({
      bindArgsParsedInputs: [workspaceId, accountId],
      ctx,
      parsedInput,
    }) =>
      zaloAccountGroupReadService.inboxPinnedMessages({
        ...parsedInput,
        workspaceId,
        accountId,
        memberScope: await conversationScopeForCaller({
          workspace: ctx.workspace,
          member: ctx.workspaceMember,
          user: ctx.user,
        }),
      }),
  )

export const updateZaloGroupTagAction = workspaceActionClient
  .bindArgsSchemas(workspaceIdAndIdRequestParams)
  .inputSchema(
    z.object({
      groupId: zodBigintAsString(),
      tagId: zodBigintAsString(),
      assigned: z.boolean(),
      commandId: z.string().min(1).max(200),
    }),
  )
  .action(
    async ({ bindArgsParsedInputs: [workspaceId, accountId], parsedInput }) => {
      const scope = await requireContactsAccess(workspaceId)
      await zaloAccountGroupService.requireInboxAccess({
        workspaceId,
        accountId,
        id: parsedInput.groupId,
        ...scope,
      })
      await zaloAccountGroupTagService.update({
        workspaceId,
        accountId,
        groupId: parsedInput.groupId,
        tagIds: [parsedInput.tagId],
        assigned: parsedInput.assigned,
      })
      return await zaloAccountGroupTagService.list({
        workspaceId,
        accountId,
        groupId: parsedInput.groupId,
      })
    },
  )
