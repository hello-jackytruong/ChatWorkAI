import {
  quotaEnforcementService,
  userQuotaService,
} from "@chatbotx.io/business"
import { ChatbotXException } from "@chatbotx.io/business/errors"
import type { HTTPMethod } from "@orpc/server"
import { ORPCError } from "@orpc/server"
import { isCloud } from "@/env"
import { BROADCAST_AUDIENCE_PREVIEW_TOKEN_PATH } from "@/features/broadcasts/lib/api-paths"
import { FILTER_VALUE_LABELS_POST_PATH } from "@/features/contact-filter/lib/api-paths"
import { CONVERSATIONS_LIST_POST_PATH } from "@/features/conversations/lib/api-paths"

export { isReadOnlyTokenAllowedMethod } from "./read-only-token-method"

export type WorkspaceAccessDenialReason = "trialExpired" | "macLimitReached"

export const DENIAL_MESSAGES: Record<WorkspaceAccessDenialReason, string> = {
  trialExpired: "Trial expired",
  macLimitReached: "Monthly active contact limit reached",
}

const DENIAL_HTTP_STATUS = 403

/**
 * HTTP methods that may run against a workspace whose owner is trial-expired
 * or over the MAC limit. Mirrors AGENTS.md invariant #14: such workspaces are
 * read/delete-only, never locked out — so GET/HEAD/DELETE stay open while
 * POST/PUT/PATCH are gated. A procedure with no declared method is treated as
 * a mutation (oRPC defaults undeclared routes to POST).
 */
const READ_OR_DELETE_METHODS = new Set<HTTPMethod>(["GET", "HEAD", "DELETE"])

export const isWorkspaceMutationMethod = (method: HTTPMethod | undefined) =>
  !READ_OR_DELETE_METHODS.has(method ?? "POST")

async function getWorkspaceOwnerAccessState(ownerId: string) {
  const accessState = await userQuotaService.getAccessState(ownerId)
  if (accessState.blocked) {
    return accessState
  }

  // getAccessState already checks ownerId's own live MAC counter, so this is a
  // no-op for a reseller acting directly or a root-tenant owner (isAtLimit
  // reduces to the same isLimitReached(ownerId, "mac") call in both cases). It
  // only adds new information when ownerId is a sub-account: isAtLimit then
  // also checks the reseller pool row, closing a pool-level MAC bypass for
  // workspaces owned by a sub-account. Costs one extra, uncached lookup of the
  // owner's tenant on every call — see resolveContext in quota-enforcement/service.ts.
  if (
    await quotaEnforcementService.isAtLimit({
      userId: ownerId,
      metric: "mac",
    })
  ) {
    return { ...accessState, blocked: true, reason: "mac" as const }
  }

  return accessState
}

/**
 * Owner-quota/trial gate shared by every workspace-scoped entry point: server
 * actions (`workspaceActionClient` in safe-action.ts), oRPC workspace-token
 * auth, and oRPC session auth (`workspaceAuthorizedMidddleware`) all wire
 * this in. Cloud-only — the self-hosted edition has no quota row and stays
 * unrestricted. Deletion is checked separately by each caller via
 * `isWorkspaceScheduledForDeletion` because it's a distinct, terminal concern
 * that must be evaluated even when quota lookups are skipped (self-hosted, or
 * "allow expired" call sites).
 */
export async function checkWorkspaceOwnerAccess(props: {
  ownerId: string
}): Promise<WorkspaceAccessDenialReason | null> {
  if (!isCloud()) {
    return null
  }

  const { blocked, reason } = await getWorkspaceOwnerAccessState(props.ownerId)
  if (!blocked) {
    return null
  }

  return reason === "mac" ? "macLimitReached" : "trialExpired"
}

/** next-safe-action flavour: thrown by `workspaceActionClient` middlewares. */
export const workspaceAccessDenialException = (
  reason: WorkspaceAccessDenialReason,
) => new ChatbotXException(DENIAL_MESSAGES[reason], reason, DENIAL_HTTP_STATUS)

/** oRPC flavour: thrown by the session and workspace-token middlewares. */
export const workspaceAccessDenialOrpcError = (
  reason: WorkspaceAccessDenialReason,
) =>
  new ORPCError(reason, {
    message: DENIAL_MESSAGES[reason],
    status: DENIAL_HTTP_STATUS,
  })

/**
 * Shared by the session (`workspaceAuthorizedMidddleware`) and workspace-token
 * oRPC gates: reads, deletes, and allow-listed POST-for-read routes (see
 * `READ_ONLY_POST_PATHS`) stay open; all other mutations are checked against
 * the owner's quota/trial state. Deliberately NOT the same membership as
 * `READ_ONLY_TOKEN_ALLOWED_POST_PATHS` — see the comments above for why each
 * path opts in independently.
 */
/**
 * Stopping a sending broadcast must stay possible on a trial-expired or
 * over-limit workspace, exactly like the builder's `stopBroadcastAction`
 * (`workspaceActionClientAllowExpired`). It only ever stops work, never starts
 * any. Gate-only allow-list: a `read_only` token still cannot call it.
 */
export const BROADCAST_STOP_TOKEN_PATH = "/v1/broadcasts/{id}/stop"

/**
 * Stopping a Marketing Messages campaign must stay possible on a trial-expired
 * or over-limit workspace, like the builder's `stopMarketingMessageAction`
 * (`workspaceActionClientAllowExpired`). It only stops work and never touches
 * Meta. Gate-only allow-list: a `read_only` token still cannot call it.
 */
export const MARKETING_MESSAGE_STOP_TOKEN_PATH =
  "/v1/marketing-messages/campaigns/{id}/stop"

/**
 * Cancelling an Automatic Customer Scan must stay possible on a trial-expired
 * or over-limit workspace, like the builder's `cancelContactScanAction`
 * (`workspaceActionClientAllowExpired`). It only stops work. Gate-only
 * allow-list: a `read_only` token still cannot call it.
 */
export const CONTACT_SCAN_CANCEL_TOKEN_PATH = "/v1/contact-scans/cancel"

/**
 * Cancelling a Contact Sync, like `cancelContactSyncAction`
 * (`workspaceActionClientAllowExpired`): it only stops work. Gate-only
 * allow-list: a `read_only` token still cannot call it.
 */
const CONTACT_SYNC_CANCEL_TOKEN_PATH = "/v1/contact-syncs/{runId}/cancel"

const READ_ONLY_POST_PATHS = new Set<string>([
  // Delete-only operations: bypass owner quota expiry, never token write authorization.
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/messages/{messageId}/hide-locally",
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/messages/{messageId}/recall",
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/messages/{messageId}/delete-on-zalo",
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/delete-on-zalo",
  CONVERSATIONS_LIST_POST_PATH,
  FILTER_VALUE_LABELS_POST_PATH,
  BROADCAST_STOP_TOKEN_PATH,
  MARKETING_MESSAGE_STOP_TOKEN_PATH,
  CONTACT_SCAN_CANCEL_TOKEN_PATH,
  CONTACT_SYNC_CANCEL_TOKEN_PATH,
  BROADCAST_AUDIENCE_PREVIEW_TOKEN_PATH,
  // Template uninstall and its cancel remove or give back copies: a
  // delete/cancel-type action, open on a trial-expired workspace like the UI
  // (invariant 14). Trial gate only — they are writes, never read_only-token.
  "/v1/template-installations/{id}/uninstall",
  "/v1/template-installations/{id}/uninstall/cancel",
  "/v1/templates/{id}/installers/{installerId}/uninstall",
])

export async function assertWorkspaceOwnerAccessForMethod(props: {
  method: HTTPMethod | undefined
  ownerId: string
  path?: string
}): Promise<void> {
  if (
    !isWorkspaceMutationMethod(props.method) ||
    (props.method === "POST" &&
      props.path &&
      READ_ONLY_POST_PATHS.has(props.path))
  ) {
    return
  }

  const denialReason = await checkWorkspaceOwnerAccess({
    ownerId: props.ownerId,
  })
  if (denialReason) {
    throw workspaceAccessDenialOrpcError(denialReason)
  }
}
