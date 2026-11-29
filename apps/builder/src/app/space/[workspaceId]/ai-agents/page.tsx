import {
  customFieldService,
  flowService,
  inboxTeamService,
  integrationOpenAIService,
  tagService,
  workspaceMemberService,
} from "@chatbotx.io/business"
import { isWorkspaceAdminMember } from "@chatbotx.io/business/workspace-member/predicates"
import { secretTextAuthSchema } from "@chatbotx.io/sdk"
import { getIdFromParams } from "@chatbotx.io/utils"
import { notFound } from "next/navigation"
import type { SearchParams } from "nuqs/server"
import { Suspense } from "react"
import { isPilotWorkspace } from "@/features/agentos/lib/config"
import { AIAgentsTable } from "@/features/ai-agents/ai-agent-table"
import { canManageJavis } from "@/features/ai-agents/lib/javis-admin-access"
import { loadAllActionOptions } from "@/features/ai-agents/lib/load-action-options"
import { listAIAgents } from "@/features/ai-agents/queries"
import { listAIAgentsRequest } from "@/features/ai-agents/schema/query"
import { AITab } from "@/features/ai-hub/ai-hub-breadcrumb"
import { AIToolsStoreProvider } from "@/features/ai-tools/provider/ai-tools-store-context"
import { listIntegrationOpenaiCompatible } from "@/features/integration-openai-compatible/queries"
import { NoAIIntegrationFound } from "@/features/integrations/components/no-ai-integration-found"
import { hasAIIntegration } from "@/features/integrations/queries/get-ai-integrations"
import { requireWorkspacePermission } from "@/lib/auth/require-workspace-permission"

type AIAgentsPageProps = {
  params: Promise<{ workspaceId: string }>
  searchParams: Promise<SearchParams>
}

export default async function AIAgentsPage(props: AIAgentsPageProps) {
  const workspaceId = getIdFromParams(await props.params, "workspaceId")
  if (!workspaceId) {
    return notFound()
  }

  const access = await requireWorkspacePermission(workspaceId, "flows")
  const isAdmin = canManageJavis({
    isSupportSession: access.isSupportSession,
    workspaceMember: access.targetWorkspaceMember,
  })
  if (!(isAdmin || (await hasAIIntegration(workspaceId)))) {
    return <NoAIIntegrationFound workspaceId={workspaceId} />
  }

  const searchParams = await props.searchParams

  const aiAgentPromises = Promise.all([
    listAIAgents({
      workspaceId,
      ...listAIAgentsRequest.parse(searchParams),
    }),
    listIntegrationOpenaiCompatible({ workspaceId }),
    isAdmin
      ? integrationOpenAIService
          .findByWorkspaceId(workspaceId)
          .then((integration) => ({
            enabled: isPilotWorkspace(workspaceId),
            openAIConnected: secretTextAuthSchema.safeParse(integration?.auth)
              .success,
          }))
      : null,
    Promise.all([
      flowService.listPublishedOptions({ workspaceId }),
      tagService.listActive({ workspaceId }),
      loadAllActionOptions((page) =>
        customFieldService.list({ workspaceId, page, perPage: 100 }),
      ),
      workspaceMemberService.listByWorkspaceId({ workspaceId }),
      inboxTeamService.listByWorkspace({ workspaceId }),
    ]).then(([flows, tags, customFields, members, inboxTeams]) => ({
      flows: flows.map((flow) => ({ label: flow.name, value: flow.id })),
      tags: tags.map((tag) => ({ label: tag.name, value: tag.id })),
      customFields: customFields.map((field) => ({
        label: field.name,
        type: field.type,
        value: field.id,
      })),
      admins: members.filter(isWorkspaceAdminMember).map((member) => ({
        label: member.user.name ?? member.user.email,
        value: member.userId,
      })),
      inboxTeams: inboxTeams.map((team) => ({
        label: team.name,
        value: team.id,
      })),
    })),
  ])

  return (
    <AIToolsStoreProvider workspaceId={workspaceId}>
      <div className="space-y-6">
        <AITab />

        <Suspense>
          <AIAgentsTable
            promises={aiAgentPromises}
            smartResponseDelaySeconds={
              access.targetWorkspace.smartResponseDelaySeconds
            }
            workspaceId={workspaceId}
          />
        </Suspense>
      </div>
    </AIToolsStoreProvider>
  )
}
