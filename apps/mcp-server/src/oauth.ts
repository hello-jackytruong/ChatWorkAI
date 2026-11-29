import type { IncomingMessage } from "node:http"
import { env } from "./env"
import { resolveHeaderValue } from "./http-headers"

// Keep in sync with MCP_OAUTH_SCOPES in packages/auth/src/mcp-config.ts;
// mcp-server does not depend on @chatbotx.io/auth.
const oauthScopes = ["openid", "profile", "email", "offline_access"]
export const protectedResourcePrefix = "/.well-known/oauth-protected-resource"
const apiPathSuffixPattern = /\/api\/?$/
const trailingSlashPattern = /\/$/

const resolveIssuer = () =>
  (
    env.CHATBOTX_MCP_OAUTH_ISSUER ??
    env.CHATBOTX_API_URL.replace(apiPathSuffixPattern, "")
  ).replace(trailingSlashPattern, "")

const resolvePublicOrigin = (req: IncomingMessage): string => {
  const publicUrl = env.CHATBOTX_MCP_PUBLIC_URL
  if (publicUrl) {
    return new URL(publicUrl).origin
  }

  const protocol =
    resolveHeaderValue(req.headers["x-forwarded-proto"]) || "http"
  const host =
    resolveHeaderValue(req.headers["x-forwarded-host"]) ||
    resolveHeaderValue(req.headers.host) ||
    "localhost"
  return `${protocol}://${host}`
}

export const buildProtectedResourceMetadata = (
  req: IncomingMessage,
  resourcePath = "/mcp",
) => {
  const resource = new URL(resolvePublicOrigin(req))
  resource.pathname = resourcePath

  return {
    resource: resource.href,
    authorization_servers: [resolveIssuer()],
    scopes_supported: oauthScopes,
    bearer_methods_supported: ["header"],
  }
}

export const buildWwwAuthenticate = (
  req: IncomingMessage,
  pathSuffix: string,
  error?: "invalid_token",
) => {
  const publicPath =
    env.CHATBOTX_MCP_PUBLIC_URL && !pathSuffix.startsWith("/mcp/")
      ? `/mcp${pathSuffix}`
      : pathSuffix
  const metadataPath = `${protectedResourcePrefix}${publicPath}`
  const metadataUrl = new URL(metadataPath, resolvePublicOrigin(req))
  const attributes = [`resource_metadata="${metadataUrl}"`]
  if (error) {
    attributes.unshift(
      'error_description="The supplied access token is invalid or expired"',
      `error="${error}"`,
    )
  }
  return `Bearer ${attributes.join(", ")}`
}
