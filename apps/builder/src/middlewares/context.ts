import type { ConversationMemberScope } from "@chatbotx.io/business"
import type {
  WorkspaceApiTokenModel,
  WorkspaceMemberModel,
  WorkspaceModel,
} from "@chatbotx.io/database/types"
import { os } from "@orpc/server"
import type { ResponseHeadersPluginContext } from "@orpc/server/plugins"
import type { SessionUser } from "@/lib/auth/utils"

// Handlers only ever need `.permission`/`.scopes` off the authenticated
// token — never `tokenHash`/`encryptedToken`. Projecting the context type
// down to this shape means a careless `logger.info({ apiToken })` at a
// handler call site can't ship a usable credential hash to logs; the full
// row still exists, but only inside workspace-token-auth.ts before this
// projection is built.
export type RequestApiToken = Pick<
  WorkspaceApiTokenModel,
  "id" | "workspaceId" | "permission" | "scopes" | "isDefault"
>

export type BaseContext = ResponseHeadersPluginContext & {
  headers: Headers
  url?: string
  requestIssuedAtMs?: number
  session?: {
    ipAddress?: string | null
    userAgent?: string | null
  }
  user?: SessionUser
  workspace?: WorkspaceModel
  apiToken?: RequestApiToken
  /**
   * The caller's real workspace membership for a mobile or Javis principal.
   * Public handlers use it for contact/conversation scope and personal
   * attribution. Workspace API tokens and MCP OAuth retain their existing
   * workspace-level access.
   */
  member?: WorkspaceMemberModel
  /** Mobile member scope resolved once per request, including inbox-team ids. */
  memberConversationScope?: Promise<ConversationMemberScope>
  /** Mobile JWT principal only: the installation the access token was issued to. */
  mobileDeviceId?: string
  /**
   * Stable identity of the workspace or channel API credential that
   * authenticated this request. The public API idempotency middleware scopes
   * keys to it.
   */
  apiCredentialId?: string
  /** Trusted, one-time approval key for a Javis mutation. */
  approvedRecipientVersion?: string
  approvedIdempotencyKey?: string
}

export const base = os.$context<BaseContext>()
