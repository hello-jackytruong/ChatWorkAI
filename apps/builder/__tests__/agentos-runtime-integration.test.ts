import { expect, test, vi } from "vitest"
import { runPilotOperation } from "@/features/agentos/lib/run-operation"

// The local fixture runs the real Python/Agno/PostgreSQL facade with a scripted
// model. ChatWork identity/data and the outbound provider boundary stay local.
vi.mock("@/lib/workspace-quota", () => ({ assertWorkspaceNotBlocked: vi.fn() }))
vi.mock("@/env", () => ({
  env: {
    AGENTOS_WORKSPACE_IDS: process.env.AGENTOS_BUILDER_TEST_WORKSPACE_ID,
    AGENTOS_URL: process.env.AGENTOS_BUILDER_TEST_URL,
    AGENTOS_INTERNAL_SECRET: process.env.AGENTOS_BUILDER_TEST_SECRET,
  },
}))
const send = vi.hoisted(() => vi.fn())
vi.mock("@chatbotx.io/business", () => ({
  isWorkspaceScheduledForDeletion: () => false,
  integrationOpenAIService: {
    findByWorkspaceId: async () => ({
      auth: { authType: "secretText", secretText: "test-only" },
    }),
  },
  workspaceMemberService: {
    findMembership: async () => ({
      userId: "51",
      workspace: { ownerId: "51" },
      role: "owner",
      permissions: { superAdmin: true },
    }),
  },
  contactInboxService: {
    findByIdForWorkspace: async () => ({
      id: "31",
      inboxId: "6",
      contactId: "7",
      sourceId: "test-recipient",
      channel: "zaloAccount",
      contactKind: "person",
    }),
  },
  aiAgentService: {
    findByIdForWorkspace: async () => ({
      id: "41",
      models: [{ provider: "openai", model: "gpt-4o-mini" }],
      javisCanSend: true,
      introduction: "Ask about this conversation.",
      prompt: "Use the supplied message sources.",
    }),
  },
}))
vi.mock("@/lib/public-api/member-scope", () => ({
  assertConversationAccessForCaller: async () => ({
    id: "23",
    contactId: "7",
    sourceId: null,
  }),
}))
vi.mock("@/features/messages/queries", () => ({
  listMessages: async () => ({
    data: [
      {
        workspaceId: "11",
        conversationId: "23",
        contactInboxId: "31",
        id: "81",
        createdAt: new Date("2026-11-11T01:00:00Z"),
        messageType: "incoming",
        text: "16:00",
      },
    ],
  }),
}))
vi.mock("@chatbotx.io/business/zalo-account", () => ({
  zaloAccountService: { findByInboxId: async () => ({ id: "9" }) },
}))
vi.mock("@chatbotx.io/business/zalo-account/canonical-send", () => ({
  zaloAccountCanonicalSendService: { send },
}))

const workspaceIdPattern = /^\d+$/

test.skipIf(!process.env.AGENTOS_BUILDER_TEST_URL)(
  "the Builder talks to the loopback AgentOS facade, resolves a durable draft and never sends on reject or replay",
  async () => {
    const endpoint = new URL(process.env.AGENTOS_BUILDER_TEST_URL ?? "")
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(endpoint.hostname)
    const workspaceId = process.env.AGENTOS_BUILDER_TEST_WORKSPACE_ID ?? ""
    expect(workspaceId).toMatch(workspaceIdPattern)
    expect(
      (process.env.AGENTOS_BUILDER_TEST_SECRET ?? "").length,
    ).toBeGreaterThanOrEqual(32)
    const actor = {
      userId: `builder-test-${crypto.randomUUID()}`,
      isSupportSession: false,
    }
    const target = {
      workspaceId,
      agentId: "41",
      conversationId: "23",
      contactInboxId: "31",
    }
    const read = () => runPilotOperation({ ...target, action: "status" }, actor)
    async function ask(message: string) {
      let state = await runPilotOperation(
        { ...target, action: "chat", message },
        actor,
      )
      for (
        let attempt = 0;
        state.status === "thinking" && attempt < 40;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        state = await read()
      }
      return state
    }
    send.mockResolvedValue({
      messageIds: ["test-provider-receipt"],
      sentCount: 1,
    })
    expect((await read()).status).toBe("empty")
    const answer = await ask("What time?")
    expect(answer.status).toBe("answered")
    expect(answer.source_ids).toContain("81@2026-11-11T01:00:00.000Z")
    const draft = await ask("DRAFT_REQUEST")
    expect(draft.status).toBe("pending")
    expect(draft.draft).toBeTruthy()
    expect(send).not.toHaveBeenCalled()
    const approve = {
      ...target,
      action: "approve" as const,
      runId: draft.run_id ?? "",
    }
    expect((await runPilotOperation(approve, actor)).status).toBe("applied")
    expect((await runPilotOperation(approve, actor)).status).toBe("applied")
    expect(await read()).toMatchObject({
      run_id: draft.run_id,
      receipt: "test-provider-receipt",
    })
    const declined = await ask("DRAFT_REQUEST")
    expect(declined.status).toBe("pending")
    expect(
      (
        await runPilotOperation(
          { ...target, action: "reject", runId: declined.run_id ?? "" },
          actor,
        )
      ).status,
    ).toBe("rejected")
    expect(send).toHaveBeenCalledTimes(1)
  },
  120_000,
)
