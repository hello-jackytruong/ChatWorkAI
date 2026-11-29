export interface OpenAPISpec {
  components?: { schemas?: Record<string, unknown> }
  paths?: Record<string, Record<string, OpenAPIOperation>>
  servers?: Array<{ url: string }>
}

type McpHitlPolicy =
  | "none"
  | "confirm_diff"
  | "confirm_destructive"
  | "confirm_outbound"
interface McpOperationMeta {
  alwaysVisible?: boolean
  destructiveHint?: boolean
  hitlPolicy?: McpHitlPolicy
  idempotentHint?: boolean
  openWorldHint?: boolean
  readOnlyHint?: boolean
  scope?: string | string[]
  visibility?: "default" | "hidden"
  workspaceDelegation?: "allow" | "deny"
}

interface OpenAPIOperation {
  deprecated?: boolean
  description?: string
  operationId?: string
  parameters?: OpenAPIParameter[]
  requestBody?: {
    content?: {
      "application/json"?: {
        schema?: OpenAPISchemaObject
      }
    }
  }
  responses?: Record<string, unknown>
  security?: Record<string, string[]>[]
  summary?: string
  tags?: string[]
  "x-mcp"?: McpOperationMeta
}

// Workspace-token security schemes only — a channel-token op (or any scheme
// this list doesn't know about) is deliberately excluded so a token type the
// MCP/CLI client doesn't hold never becomes a tool that always 401s.
const WORKSPACE_TOKEN_SECURITY_SCHEMES = new Set([
  "bearerAuth",
  "developerAccessToken",
  "tokenInSearchParams",
])

/**
 * `undefined` security means the document-level default applies (workspace
 * token, in this API) — true. An explicit `security` array is true only if
 * at least one alternative names a workspace-token scheme; `[]` (no auth) or
 * an array of non-workspace schemes (e.g. `channelApiToken`) is false.
 */
export function isWorkspaceTokenOperation(
  operation: OpenAPIOperation,
): boolean {
  if (!operation.security) {
    return true
  }

  return operation.security.some((requirement) =>
    Object.keys(requirement).some((scheme) =>
      WORKSPACE_TOKEN_SECURITY_SCHEMES.has(scheme),
    ),
  )
}

interface OpenAPIParameter {
  description?: string
  in: "path" | "query" | "header" | "cookie"
  name: string
  required?: boolean
  schema?: OpenAPISchemaObject
}

interface OpenAPISchemaObject {
  allOf?: OpenAPISchemaObject[]
  anyOf?: OpenAPISchemaObject[]
  default?: unknown
  description?: string
  enum?: unknown[]
  format?: string
  items?: OpenAPISchemaObject
  nullable?: boolean
  oneOf?: OpenAPISchemaObject[]
  properties?: Record<string, OpenAPISchemaObject>
  required?: string[]
  type?: string
}

interface DynamicToolAnnotations {
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
  readOnlyHint: boolean
  title: string
}

export interface DynamicTool {
  alwaysVisible: boolean
  annotations: DynamicToolAnnotations
  baseUrl: string
  bodyParamNames: string[]
  description: string
  hitlPolicy: McpHitlPolicy
  inputSchema: {
    type: "object"
    properties: Record<string, unknown>
    required?: string[]
  }
  method: string
  name: string
  pathParamNames: string[]
  pathTemplate: string
  queryParamNames: string[]
  scope?: string | string[]
  tags: string[]
  visibility: "default" | "hidden"
}

export function toSnakeCase(str: string): string {
  return str
    .replace(/([A-Z]{2,})(?=[A-Z][a-z]|$)/g, "_$1")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[.\-\s]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
}

function extractPathParamNames(pathTemplate: string): string[] {
  const matches = pathTemplate.match(/\{([^}]+)\}/g)
  return matches ? matches.map((m) => m.slice(1, -1)) : []
}

/**
 * `x-mcp` hints override; otherwise inferred from the HTTP method — a GET is
 * read-only and idempotent by convention, a DELETE is destructive (and still
 * idempotent: deleting twice is a no-op), everything else (POST/PUT/PATCH)
 * defaults to none of the three.
 */
function buildAnnotations(
  method: string,
  operation: OpenAPIOperation,
  fallbackTitle: string,
): DynamicToolAnnotations {
  const meta = operation["x-mcp"]
  const upperMethod = method.toUpperCase()
  return {
    title: operation.summary?.trim() || fallbackTitle,
    readOnlyHint: meta?.readOnlyHint ?? upperMethod === "GET",
    destructiveHint: meta?.destructiveHint ?? upperMethod === "DELETE",
    idempotentHint:
      meta?.idempotentHint ??
      (upperMethod === "GET" ||
        upperMethod === "PUT" ||
        upperMethod === "DELETE"),
    openWorldHint:
      meta?.openWorldHint ?? meta?.hitlPolicy === "confirm_outbound",
  }
}

const resolveHitlPolicy = (
  meta: McpOperationMeta | undefined,
  annotations: DynamicToolAnnotations,
): McpHitlPolicy =>
  meta?.hitlPolicy ?? (annotations.readOnlyHint ? "none" : "confirm_diff")

type TaggedGuideName =
  | "flows-and-automation"
  | "contacts-and-pipelines"
  | "inbox-and-handover"
const GUIDE_BY_TAG: Partial<Record<string, TaggedGuideName>> = {
  Broadcasts: "flows-and-automation",
  Contacts: "contacts-and-pipelines",
  Conversations: "inbox-and-handover",
  Flows: "flows-and-automation",
  "Inbox Teams": "inbox-and-handover",
  Pipelines: "contacts-and-pipelines",
  Teams: "inbox-and-handover",
}

/**
 * `summary` is the short, always-present label; `description` (when a route
 * sets one) carries the long-form usage guidance an agent needs to pick the
 * right tool — example payloads, valid values, edge cases. Joining both
 * (instead of preferring one) means an endpoint author never has to choose
 * which one the MCP tool actually sees.
 */
function buildToolDescription(
  operation: OpenAPIOperation,
  meta: McpOperationMeta | undefined,
  annotations: DynamicToolAnnotations,
): string {
  const parts = [operation.summary, operation.description].filter(
    (part): part is string => Boolean(part),
  )
  const requirements: string[] = []
  if (meta?.scope) {
    const scopes = Array.isArray(meta.scope)
      ? meta.scope.join(" or ")
      : meta.scope
    requirements.push(`Requires token scope: ${scopes}.`)
  }
  if (!annotations.readOnlyHint) {
    requirements.push("Requires a full (non read-only) token.")
  }
  const guideName = operation.tags
    ?.map((tag) => GUIDE_BY_TAG[tag])
    .find((candidate): candidate is TaggedGuideName => candidate !== undefined)
  if (guideName) {
    requirements.push(
      `For the operational procedure, call get_guide with name "${guideName}".`,
    )
  }
  if (requirements.length > 0) {
    parts.push(requirements.join("\n"))
  }

  return parts.length > 0 ? parts.join("\n\n") : (operation.operationId ?? "")
}

const resolveBodySchema = (
  bodySchema: OpenAPISchemaObject | undefined,
):
  | {
      properties: Record<string, OpenAPISchemaObject>
      required: string[]
    }
  | undefined => {
  if (!bodySchema) {
    return
  }

  if (bodySchema.properties) {
    return {
      properties: bodySchema.properties,
      required: bodySchema.required ?? [],
    }
  }

  if (bodySchema.allOf) {
    const properties: Record<string, OpenAPISchemaObject> = {}
    const required: string[] = []
    for (const branch of bodySchema.allOf) {
      for (const [key, value] of Object.entries(branch.properties ?? {})) {
        properties[key] = value
      }
      for (const key of branch.required ?? []) {
        if (!required.includes(key)) {
          required.push(key)
        }
      }
    }
    return Object.keys(properties).length > 0
      ? { properties, required }
      : undefined
  }

  const variants = [...(bodySchema.anyOf ?? []), ...(bodySchema.oneOf ?? [])]
  if (variants.length === 0) {
    return
  }

  const properties: Record<string, OpenAPISchemaObject> = {}
  for (const branch of variants) {
    for (const [key, value] of Object.entries(branch.properties ?? {})) {
      properties[key] = value
    }
  }
  // Branch requirements are intentionally omitted: per-property anyOf wrappers
  // would be more precise, but are noisier for an LLM tool schema.
  return Object.keys(properties).length > 0
    ? { properties, required: [] }
    : undefined
}

function buildInputSchema(operation: OpenAPIOperation): {
  schema: DynamicTool["inputSchema"]
  bodyParamNames: string[]
  queryParamNames: string[]
} {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  const bodyParamNames: string[] = []
  const queryParamNames: string[] = []

  for (const param of operation.parameters ?? []) {
    if (param.in !== "path" && param.in !== "query") {
      continue
    }
    const schema: Record<string, unknown> = {
      ...(param.schema ?? { type: "string" }),
    }
    if (param.description) {
      schema.description = param.description
    }
    properties[param.name] = schema
    if (param.required || param.in === "path") {
      required.push(param.name)
    }
    if (param.in === "query") {
      queryParamNames.push(param.name)
    }
  }

  const bodySchema = resolveBodySchema(
    operation.requestBody?.content?.["application/json"]?.schema,
  )
  if (bodySchema) {
    for (const [key, value] of Object.entries(bodySchema.properties)) {
      properties[key] = value
      bodyParamNames.push(key)
    }
    for (const key of bodySchema.required) {
      if (!required.includes(key)) {
        required.push(key)
      }
    }
  }

  return {
    schema: {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    bodyParamNames,
    queryParamNames,
  }
}

export function parseOperation(
  pathTemplate: string,
  method: string,
  operation: OpenAPIOperation,
  baseUrl: string,
): DynamicTool | null {
  if (
    !operation.operationId ||
    operation.deprecated ||
    !isWorkspaceTokenOperation(operation)
  ) {
    return null
  }

  const operationId = operation.operationId

  const { schema, bodyParamNames, queryParamNames } =
    buildInputSchema(operation)
  const meta = operation["x-mcp"]
  const annotations = buildAnnotations(method, operation, operationId)
  const hitlPolicy = resolveHitlPolicy(meta, annotations)
  const inputSchema =
    hitlPolicy === "none"
      ? schema
      : {
          ...schema,
          properties: {
            ...schema.properties,
            _confirm: {
              description:
                "Set to true only after the user has reviewed the proposed action and explicitly confirmed it.",
              type: "boolean",
            },
          },
        }
  return {
    alwaysVisible: meta?.alwaysVisible === true,
    annotations,
    baseUrl,
    bodyParamNames,
    description: buildToolDescription(operation, meta, annotations),
    hitlPolicy,
    inputSchema,
    method: method.toUpperCase(),
    name: toSnakeCase(operationId),
    pathParamNames: extractPathParamNames(pathTemplate),
    pathTemplate,
    queryParamNames,
    scope: meta?.scope,
    tags: operation.tags ?? [],
    visibility: meta?.visibility === "default" ? "default" : "hidden",
  }
}
