import { env } from "@/env"

export function isPilotWorkspace(workspaceId: string) {
  return Boolean(
    env.AGENTOS_INTERNAL_SECRET &&
      env.AGENTOS_URL &&
      env.AGENTOS_WORKSPACE_IDS?.split(",").some(
        (entry) => entry.trim() === workspaceId,
      ),
  )
}
