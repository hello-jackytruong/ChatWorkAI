import { env } from "@/env"
import {
  getMcpPublicPath,
  getMcpPublicUrl,
  mcpOAuthScopes,
} from "@/features/mcp-oauth/lib/mcp-oauth"

export const GET = async (
  _request: Request,
  context: {
    params: Promise<{ path: string[] }>
  },
) => {
  const { path } = await context.params
  const resourcePath = `/${path.join("/")}`
  const mcpUrl = new URL(getMcpPublicUrl())
  const mcpPath = getMcpPublicPath()
  if (
    !mcpPath ||
    mcpUrl.origin !== new URL(env.NEXT_PUBLIC_BUILDER_URL).origin ||
    !(resourcePath === mcpPath || resourcePath.startsWith(`${mcpPath}/`))
  ) {
    return new Response(null, { status: 404 })
  }

  // Discovery identifies the transport the client actually contacted.
  // The OAuth provider still normalizes these paths to its shared audience.
  const resource = new URL(mcpUrl.origin)
  resource.pathname = resourcePath

  return Response.json(
    {
      resource: resource.href,
      authorization_servers: [env.BETTER_AUTH_URL],
      scopes_supported: mcpOAuthScopes,
      bearer_methods_supported: ["header"],
    },
    { headers: { "Cache-Control": "no-store" } },
  )
}
