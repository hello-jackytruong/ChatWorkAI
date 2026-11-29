import { ORPCError } from "@orpc/server"
import { env } from "@/env"
import { runtimeState } from "../schema"

export async function pilotRequest(
  operation: "chat" | "status" | "claim" | "settle" | "reject",
  payload: {
    workspace_id: string
    user_id: string
    conversation_id: string
    contact_inbox_id: string
    agent_id: string
    model_id?: string
    target_version?: string
    can_propose?: boolean
    agent_prompt?: string
    introduction?: string
    message?: string
    sources?: { id: string; text: string }[]
    run_id?: string
    outcome?: "queued" | "applied" | "unknown" | "failed"
    receipt?: string
  },
) {
  if (!(env.AGENTOS_URL && env.AGENTOS_INTERNAL_SECRET)) {
    throw new ORPCError("NOT_FOUND")
  }
  const response = await fetch(
    new URL(`/pilot/${operation}`, env.AGENTOS_URL),
    {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${env.AGENTOS_INTERNAL_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(65_000),
    },
  )
  if (!response.ok) {
    if (response.status === 404) {
      throw new ORPCError("NOT_FOUND")
    }
    if (response.status === 409) {
      throw new ORPCError("CONFLICT")
    }
    throw new ORPCError("BAD_GATEWAY")
  }
  const state = runtimeState.parse(await response.json())
  if (payload.run_id && state.run_id !== payload.run_id) {
    throw new ORPCError("BAD_GATEWAY")
  }
  return state
}
