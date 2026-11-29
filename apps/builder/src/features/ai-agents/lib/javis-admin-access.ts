import { isWorkspaceAdminMember } from "@chatbotx.io/business/workspace-member/predicates"
import { workspaceMemberRoles } from "@chatbotx.io/database/partials"
import { notFound } from "next/navigation"

type AdminContext = {
  isSupportSession: boolean
  workspaceMember: { role: string; permissions: unknown }
}

export function canManageJavis(context: AdminContext) {
  if (context.isSupportSession) {
    return false
  }
  const role = workspaceMemberRoles.safeParse(context.workspaceMember.role)
  return (
    role.success &&
    isWorkspaceAdminMember({
      role: role.data,
      permissions: context.workspaceMember.permissions,
    })
  )
}

export function assertJavisSendSettingAccess(
  value: boolean | readonly string[] | undefined,
  context: AdminContext,
) {
  if (value !== undefined && !canManageJavis(context)) {
    notFound()
  }
}
