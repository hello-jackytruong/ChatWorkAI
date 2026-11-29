import {
  type DynamicTool,
  type OpenAPISpec,
  parseOperation,
} from "@chatbotx.io/utils/mcp-openapi"
import { env } from "./env"

export {
  type DynamicTool,
  isWorkspaceTokenOperation,
  toSnakeCase,
} from "@chatbotx.io/utils/mcp-openapi"

import { fetchWithTimeout } from "./http"
import type { TokenIntrospection } from "./token-introspection"

let cachedTools: DynamicTool[] | null = null

const toolsByName = new Map<string, DynamicTool>()
let cachedEtag: string | null = null
let fetchedAtMs = 0
// Coalesces concurrent refresh attempts (e.g. several `tools/list` calls
// landing after the TTL expires) onto one in-flight fetch instead of firing
// one HTTP request per caller.
let refreshInFlight: Promise<DynamicTool[]> | null = null

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"])

function parseToolsFromSpec(spec: OpenAPISpec): DynamicTool[] {
  const baseUrl = spec.servers?.[0]?.url ?? env.CHATBOTX_API_URL
  const tools: DynamicTool[] = []

  for (const [pathTemplate, pathItem] of Object.entries(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(method)) {
        continue
      }

      const tool = parseOperation(pathTemplate, method, operation, baseUrl)
      if (tool) {
        tools.push(tool)
      }
    }
  }

  return tools
}

/**
 * Fetches the spec with a conditional `If-None-Match` when we already hold
 * an ETag. A 304 means the previously parsed `cachedTools` are still
 * current — the response body is empty, so re-parsing isn't needed or
 * possible. `fetchedAtMs` is bumped either way so the TTL window restarts
 * from the moment freshness was confirmed, not just from the last real body
 * fetch.
 */
async function fetchAndParseSpec(): Promise<DynamicTool[]> {
  const specUrl = `${env.CHATBOTX_API_URL}/public-spec.json`

  const response = await fetchWithTimeout(
    specUrl,
    {
      headers: {
        Accept: "application/json",
        ...(cachedEtag ? { "If-None-Match": cachedEtag } : {}),
      },
    },
    env.CHATBOTX_HTTP_TIMEOUT_MS,
  )

  if (response.status === 304 && cachedTools !== null) {
    fetchedAtMs = Date.now()
    return cachedTools
  }

  if (!response.ok) {
    throw new Error(
      `Failed to fetch OpenAPI spec from ${specUrl}: ${response.status} ${response.statusText}`,
    )
  }

  const spec = (await response.json()) as OpenAPISpec
  const tools = parseToolsFromSpec(spec)

  toolsByName.clear()
  const deduplicatedTools: DynamicTool[] = []
  for (const tool of tools) {
    if (toolsByName.has(tool.name)) {
      console.error(
        `Duplicate MCP tool name "${tool.name}" in OpenAPI spec; keeping the first operation.`,
      )
      continue
    }
    toolsByName.set(tool.name, tool)
    deduplicatedTools.push(tool)
  }

  // `tools/list` serves `cachedTools` (see the return below and the 304
  // fast-path above), so it must match `toolsByName` exactly — otherwise a
  // duplicate name is advertised twice while `tools/call` can only ever
  // dispatch to the first, permanently wasting a slot in the client's
  // context window on an unreachable tool.
  cachedTools = deduplicatedTools
  cachedEtag = response.headers.get("ETag")
  fetchedAtMs = Date.now()
  // stderr keeps this out of the stdio MCP transport stream
  console.error(`Loaded ${deduplicatedTools.length} tools from OpenAPI spec`)
  return deduplicatedTools
}

export async function loadOpenApiSpec(): Promise<DynamicTool[]> {
  if (cachedTools !== null) {
    return cachedTools
  }
  refreshInFlight ??= fetchAndParseSpec().finally(() => {
    refreshInFlight = null
  })
  return await refreshInFlight
}

/**
 * Call on every `tools/list` (cheap when fresh: one `Date.now()` comparison,
 * no network call) so a spec change on the server side — a new endpoint, a
 * renamed operation — shows up without restarting the MCP server. Concurrent
 * callers during the same stale window share one in-flight fetch. A failed
 * background refresh logs to stderr and keeps serving the last good
 * `cachedTools` rather than surfacing the error to the caller — a transient
 * API blip must not take down tool listing for every connected session.
 */
export async function refreshOpenApiSpecIfStale(): Promise<DynamicTool[]> {
  if (cachedTools === null) {
    return await loadOpenApiSpec()
  }

  const isStale = Date.now() - fetchedAtMs >= env.CHATBOTX_SPEC_TTL_MS
  if (!isStale) {
    return cachedTools
  }

  if (!refreshInFlight) {
    refreshInFlight = fetchAndParseSpec()
      .catch((error: unknown) => {
        console.error(
          `Background OpenAPI spec refresh failed, keeping previous tool list: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return cachedTools ?? []
      })
      .finally(() => {
        refreshInFlight = null
      })
  }

  return await refreshInFlight
}

export function getCachedTools(): DynamicTool[] {
  return cachedTools ?? []
}

export const getToolByName = (name: string): DynamicTool | undefined =>
  toolsByName.get(name)

function isVisibleForScope(
  tool: DynamicTool,
  introspection: TokenIntrospection | null,
): boolean {
  // Fail OPEN: introspection unavailable (network blip, unexpected
  // response) must not hide every tool — enforcement of scope/permission
  // still happens server-side on the actual call; this is a `tools/list`
  // display concern only.
  if (introspection === null) {
    return true
  }

  // `readOnlyHint` (method-inferred for GET, or explicit `x-mcp.readOnlyHint`
  // for a POST that's actually a read in disguise) is the single source of
  // truth here — no separate allowlist to keep in sync.
  if (
    introspection.permission === "read_only" &&
    !tool.annotations.readOnlyHint
  ) {
    return false
  }

  // `alwaysVisible` (discovery endpoints like `capabilities.get`/`token.get`)
  // and an unrestricted token (`scopes: null`) both skip the scope check.
  if (tool.alwaysVisible || introspection.scopes === null) {
    return true
  }

  if (tool.scope === undefined) {
    return false
  }
  const requiredScopes = Array.isArray(tool.scope) ? tool.scope : [tool.scope]
  const grantedScopes = introspection.scopes
  return requiredScopes.some((scope) => grantedScopes.includes(scope))
}

/**
 * The `tools/list` surface — `visibility: "default"` operations only,
 * further narrowed to what `introspection` (the calling token's
 * permission/scopes, from `GET /v1/token`) allows when provided. Everything
 * excluded here is still reachable via `search_tools` / `call_tool` against
 * `getCachedTools()`, which is never filtered.
 */
export function getVisibleTools(
  introspection?: TokenIntrospection | null,
): DynamicTool[] {
  return getCachedTools().filter(
    (tool) =>
      tool.visibility === "default" &&
      isVisibleForScope(tool, introspection ?? null),
  )
}
