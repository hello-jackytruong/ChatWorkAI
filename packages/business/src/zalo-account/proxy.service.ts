import {
  connectionRepository,
  connectSessionRepository,
  integrationZaloAccountRepository,
} from "@chatbotx.io/database/repositories"
import {
  type EncryptedData,
  encryptedDataSchema,
  encryptUtils,
} from "@chatbotx.io/encryption"
import { z } from "zod"
import { notFoundException, validationException } from "../errors"
import { checkSsrfSafety } from "../net/ssrf-guard"

const SCHEME = /^https?:\/\//i
const hasUnsafeCharacters = (value: string) =>
  value.split("").some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 || code === 92
  })
const secret = z.object({ url: z.string().min(1).max(2048) })
type AccountScope = { workspaceId: string; accountId: string }

const aad = ({ workspaceId, accountId }: AccountScope) =>
  `zalo-account:${workspaceId}:${accountId}:proxy`

function parseProxyUrl(raw: string): URL {
  try {
    if (raw.length <= 2048 && SCHEME.test(raw) && !hasUnsafeCharacters(raw)) {
      const url = new URL(raw)
      if (
        url.hostname &&
        url.port !== "0" &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash &&
        !hasUnsafeCharacters(decodeURIComponent(url.username)) &&
        !hasUnsafeCharacters(decodeURIComponent(url.password))
      ) {
        return url
      }
    }
  } catch {
    // Validation errors never include URL input or decoding errors.
  }
  throw validationException("proxyUrl", "Invalid Zalo proxy URL")
}

async function findConfiguration(scope: AccountScope) {
  const row = await integrationZaloAccountRepository.findProxyConfiguration({
    workspaceId: scope.workspaceId,
    id: scope.accountId,
  })
  if (!row) {
    throw notFoundException("Zalo Account not found")
  }
  return row.proxy
}

function projectConfiguration(origin?: string) {
  return origin ? { configured: true, origin } : { configured: false }
}

export const zaloAccountProxyService = {
  async get(scope: AccountScope) {
    return projectConfiguration((await findConfiguration(scope))?.origin)
  },

  async update(scope: AccountScope & { proxyUrl: string | null }) {
    // Check the workspace owns the account before resolving a caller-supplied host.
    await findConfiguration(scope)
    let proxy: {
      encryptedUrl: EncryptedData
      origin: string
    } | null = null
    if (scope.proxyUrl !== null) {
      const url = parseProxyUrl(scope.proxyUrl)
      if ((await checkSsrfSafety(url.origin)).unsafe) {
        throw validationException(
          "proxyUrl",
          "Zalo proxy destination is not allowed",
        )
      }
      proxy = {
        origin: url.origin,
        encryptedUrl: await encryptUtils.encryptObject(
          { url: url.href },
          aad(scope),
        ),
      }
    }
    if (
      !(await integrationZaloAccountRepository.setProxyConfiguration({
        workspaceId: scope.workspaceId,
        id: scope.accountId,
        proxy,
      }))
    ) {
      throw notFoundException("Zalo Account not found")
    }
    return projectConfiguration(proxy?.origin)
  },

  /** Gateway only. The transport revalidates and pins the network destination. */
  async loadForAccount(scope: AccountScope): Promise<string | undefined> {
    const proxy = await findConfiguration(scope)
    if (!proxy) {
      return
    }
    try {
      const credentials = await encryptUtils.decryptObject(
        encryptedDataSchema.parse(proxy.encryptedUrl),
        secret,
        aad(scope),
      )
      return parseProxyUrl(credentials.url).href
    } catch {
      throw new Error("Zalo proxy credentials are unavailable")
    }
  },

  /** A reauthorization QR inherits its target account's settings. */
  async loadForSession(input: { workspaceId: string; sessionId: string }) {
    const session = await connectSessionRepository.findByIdForWorkspace({
      workspaceId: input.workspaceId,
      id: input.sessionId,
    })
    if (
      session?.provider !== "zaloAccount" ||
      session.status !== "pending" ||
      session.expiresAt.getTime() <= Date.now()
    ) {
      throw new Error("Zalo Account QR session is unavailable")
    }
    if (session.purpose !== "reconnect") {
      return
    }
    const connection =
      session.targetConnectionId &&
      (await connectionRepository.findById({ id: session.targetConnectionId }))
    if (
      !connection ||
      connection.workspaceId !== input.workspaceId ||
      connection.provider !== "zaloAccount" ||
      !connection.inboxId
    ) {
      throw new Error("Zalo Account QR target is unavailable")
    }
    const account =
      await integrationZaloAccountRepository.findByInboxIdForWorkspace({
        workspaceId: input.workspaceId,
        inboxId: connection.inboxId,
      })
    // Generic disconnect removes the satellite. Such a reauthorization has no proxy settings.
    if (!account) {
      return
    }
    return await this.loadForAccount({
      workspaceId: input.workspaceId,
      accountId: account.id,
    })
  },
}
