import {
  contactInboxService,
  isWorkspaceScheduledForDeletion,
  workspaceMemberService,
} from "@chatbotx.io/business"
import { isWorkspaceAdminMember } from "@chatbotx.io/business/workspace-member/predicates"
import { ORPCError } from "@orpc/server"
import { assertConversationAccessForCaller } from "@/lib/public-api/member-scope"
import { assertWorkspaceNotBlocked } from "@/lib/workspace-quota"
import type { PilotInput } from "../schema"
import { isPilotWorkspace } from "./config"

export type Actor = { userId: string; isSupportSession: boolean }
export type Target = Pick<
  PilotInput,
  "workspaceId" | "conversationId" | "contactInboxId" | "agentId"
>

export async function authorize(
  input: Target,
  actor: Actor,
  forInference = false,
) {
  const { workspaceId } = input
  if (actor.isSupportSession || !isPilotWorkspace(workspaceId)) {
    throw new ORPCError("NOT_FOUND")
  }
  const member = await workspaceMemberService.findMembership({
    workspaceId,
    userId: actor.userId,
  })
  if (!(member && isWorkspaceAdminMember(member))) {
    throw new ORPCError("NOT_FOUND")
  }
  if (isWorkspaceScheduledForDeletion(member.workspace)) {
    throw new ORPCError("NOT_FOUND")
  }
  if (forInference) {
    await assertWorkspaceNotBlocked(member.workspace.ownerId)
  }
  const conversation = await assertConversationAccessForCaller(
    {
      workspace: { id: workspaceId },
      member,
      user: { id: actor.userId },
    },
    input.conversationId,
  )
  const contactInbox = await contactInboxService.findByIdForWorkspace({
    id: input.contactInboxId,
    workspaceId,
  })
  if (
    !contactInbox ||
    contactInbox.contactId !== conversation.contactId ||
    conversation.sourceId !== null ||
    contactInbox.contactKind !== "person"
  ) {
    throw new ORPCError("NOT_FOUND")
  }
  return contactInbox
}
