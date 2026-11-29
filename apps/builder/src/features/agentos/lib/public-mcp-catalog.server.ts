import { workspaceApiTokenScopes } from "@chatbotx.io/database/partials"
import { z } from "zod"

const routeContract = z.object({
  method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
  path: z.string().startsWith("/v1/"),
  operationId: z.string().min(1),
  tool: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/),
  access: z.enum(["read", "manage"]),
  scopes: workspaceApiTokenScopes.array().nonempty(),
  fields: z.array(z.string()),
  required: z.array(z.string()),
})

export async function loadWorkspaceMcpCatalog() {
  // The local Builder image owns both the procedures and this metadata. Never
  // use the request Host, tenant URL or a member's configured MCP connection.
  const port = Number(
    process.env.PORT ?? (process.env.NODE_ENV === "development" ? 3123 : 3000),
  )
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Invalid Builder port")
  }
  const response = await fetch(
    `http://127.0.0.1:${port}/api/public-spec.json?view=javis`,
    {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    },
  )
  if (!response.ok) {
    throw new Error("Workspace MCP discovery is unavailable")
  }
  return routeContract
    .array()
    .nonempty()
    .parse(await response.json())
}
