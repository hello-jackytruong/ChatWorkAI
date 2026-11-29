import { isWorkspaceScheduledForDeletion } from "@chatbotx.io/business"
import { getIdFromParams } from "@chatbotx.io/utils"
import { notFound } from "next/navigation"
import { z } from "zod"
import { FullBleed } from "@/components/full-bleed"
import { isPilotWorkspace } from "@/features/agentos/lib/config"
import { WorkspaceAssistant } from "@/features/agentos/workspace-assistant"
import { canManageJavis } from "@/features/ai-agents/lib/javis-admin-access"
import { getCurrentUserAndTargetWorkspace } from "@/lib/auth/utils"

export default async function JavisPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>
  searchParams: Promise<{
    thread?: string | string[]
    turn?: string | string[]
  }>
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

  const query = await searchParams
  const thread = z.uuid().safeParse(query.thread)
  const turn = z.uuid().safeParse(query.turn)

  return (
    <FullBleed>
      <WorkspaceAssistant
        initialSourceTurnId={
          thread.success && turn.success ? turn.data : undefined
        }
        initialThreadId={thread.data}
        key={`${workspaceId}-${thread.data ?? ""}-${turn.data ?? ""}`}
        workspaceId={workspaceId}
      />
    </FullBleed>
  )
}
