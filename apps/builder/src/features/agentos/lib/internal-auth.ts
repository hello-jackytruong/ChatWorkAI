import { createHash, timingSafeEqual } from "node:crypto"
import { env } from "@/env"

function digest(value: string) {
  return createHash("sha256").update(value).digest()
}

export function authorizeInternalAgentOS(request: Request): 401 | 404 | null {
  const host = "builder:3000"
  const forwardedHost = request.headers.get("x-forwarded-host")
  if (
    request.headers.get("host") !== host ||
    (forwardedHost !== null && forwardedHost !== host) ||
    request.headers.has("forwarded")
  ) {
    return 404
  }
  const secret = env.AGENTOS_INTERNAL_SECRET
  const authorization = request.headers.get("authorization")
  return secret &&
    authorization &&
    timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))
    ? null
    : 401
}
