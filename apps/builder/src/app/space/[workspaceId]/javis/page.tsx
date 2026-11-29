import { isWorkspaceScheduledForDeletion } from "@chatbotx.io/business"
import { getIdFromParams } from "@chatbotx.io/utils"
import { notFound } from "next/navigation"
import { FullBleed } from "@/components/full-bleed"
import { isPilotWorkspace } from "@/features/agentos/lib/config"
import { WorkspaceAssistant } from "@/features/agentos/workspace-assistant"
import { canManageJavis } from "@/features/ai-agents/lib/javis-admin-access"
import { getCurrentUserAndTargetWorkspace } from "@/lib/auth/utils"

export default async function JavisPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>
}) {
  const workspaceId = getIdFromParams(await params, "workspaceId")
  if (!(workspaceId && isPilotWorkspace(workspaceId))) {
    notFound()
  }
  const access = await getCurrentUserAndTargetWorkspace(workspaceId)
  if (
    !access ||
    isWorkspaceScheduledForDeletion(access.targetWorkspace) ||
    !canManageJavis({
      isSupportSession: access.isSupportSession,
      workspaceMember: access.targetWorkspaceMember,
    })
  ) {
    notFound()
  }

  return (
    <FullBleed>
      <WorkspaceAssistant key={workspaceId} workspaceId={workspaceId} />
    </FullBleed>
  )
}
