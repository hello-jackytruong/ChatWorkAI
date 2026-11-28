import { zaloAccountDashboardService } from "@chatbotx.io/business/zalo-account"
import { getIdFromParams } from "@chatbotx.io/utils"
import { notFound } from "next/navigation"
import { ZaloAccountManage } from "@/features/zalo-accounts/components/zalo-account-manage"
import { zaloDashboardResource } from "@/features/zalo-accounts/schema/dashboard"
import { requireWorkspacePermission } from "@/lib/auth/require-workspace-permission"
import { requireVisibleChannel } from "@/lib/workspace/require-visible-channel"
import { resolveChannelCreatable } from "@/lib/workspace/resolve-channel-creatable"

export default async function SettingChannelZaloAccountPage(props: {
  params: Promise<{ workspaceId: string }>
}) {
  const workspaceId = getIdFromParams(await props.params, "workspaceId")
  if (!workspaceId) {
    return notFound()
  }
  await requireVisibleChannel(workspaceId, "zaloAccount")
  await requireWorkspacePermission(workspaceId, "superAdmin")
  const [dashboard, canCreate] = await Promise.all([
    zaloAccountDashboardService.list({ workspaceId }),
    resolveChannelCreatable(workspaceId, "zaloAccount"),
  ])
  return (
    <ZaloAccountManage
      canCreate={canCreate}
      initialDashboard={zaloDashboardResource.parse(dashboard)}
      workspaceId={workspaceId}
    />
  )
}
