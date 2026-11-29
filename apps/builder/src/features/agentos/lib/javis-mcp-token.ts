import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import { env } from "@/env"

export const JAVIS_MCP_TOKEN_PREFIX = "javis."
const TOKEN_LIFETIME_SECONDS = 90
const TOKEN_MAX_LENGTH = 2048
const SHA256_HEX = /^[a-f0-9]{64}$/
const BASE64_URL = /^[a-zA-Z0-9_-]+$/
const encoder = new TextEncoder()

const identity = z.strictObject({
  workspace_id: zodBigintIdAsString(),
  user_id: z.string().min(1).max(128),
  agent_id: zodBigintIdAsString(),
  run_id: z.uuid(),
})

export const javisMcpReadGrant = identity.extend({ access: z.literal("read") })

const javisMcpManageGrant = identity.extend({
  access: z.literal("manage"),
  mutation: z.strictObject({
    operationId: z.string().min(1).max(128),
    approvalId: z.uuid(),
    recipientVersion: z.string().regex(SHA256_HEX).optional(),
    inputHash: z.string().regex(SHA256_HEX),
  }),
})

const expires = z.object({ expires: z.int().positive() })
const signedGrant = z.discriminatedUnion("access", [
  javisMcpReadGrant.extend(expires.shape),
  javisMcpManageGrant.extend(expires.shape),
])

export type JavisMcpGrant =
  | z.infer<typeof javisMcpReadGrant>
  | z.infer<typeof javisMcpManageGrant>

function toBase64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
}

function fromBase64Url(value: string) {
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.charCodeAt(0),
  )
}

function signingKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(`chatwork/javis-mcp-delegation/v1\0${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )
}

export async function issueJavisMcpToken(grant: JavisMcpGrant) {
  const secret = env.BETTER_AUTH_SECRET
  if (!secret) {
    throw new Error("Javis MCP delegation is unavailable")
  }
  const claims = signedGrant.parse({
    ...grant,
    expires: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS,
  })
  const body = toBase64Url(encoder.encode(JSON.stringify(claims)))
  const message = JAVIS_MCP_TOKEN_PREFIX + body
  const signature = await crypto.subtle.sign(
    "HMAC",
    await signingKey(secret),
    encoder.encode(message),
  )
  return {
    access_token: `${message}.${toBase64Url(new Uint8Array(signature))}`,
    expires_in: TOKEN_LIFETIME_SECONDS,
  }
}

export async function verifyJavisMcpToken(token: string) {
  const secret = env.BETTER_AUTH_SECRET
  if (
    !(secret && token.startsWith(JAVIS_MCP_TOKEN_PREFIX)) ||
    token.length > TOKEN_MAX_LENGTH
  ) {
    return null
  }
  const [body, signature, ...rest] = token
    .slice(JAVIS_MCP_TOKEN_PREFIX.length)
    .split(".")
  if (
    !(body && signature) ||
    rest.length ||
    !BASE64_URL.test(body) ||
    !BASE64_URL.test(signature)
  ) {
    return null
  }
  try {
    const authentic = await crypto.subtle.verify(
      "HMAC",
      await signingKey(secret),
      fromBase64Url(signature),
      encoder.encode(JAVIS_MCP_TOKEN_PREFIX + body),
    )
    if (!authentic) {
      return null
    }
    const claims = signedGrant.safeParse(
      JSON.parse(new TextDecoder().decode(fromBase64Url(body))),
    )
    const now = Math.floor(Date.now() / 1000)
    if (
      !claims.success ||
      claims.data.expires <= now ||
      claims.data.expires > now + TOKEN_LIFETIME_SECONDS
    ) {
      return null
    }
    return claims.data
  } catch {
    return null
  }
}
