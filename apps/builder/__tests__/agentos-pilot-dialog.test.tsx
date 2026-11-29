import {
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterAll, beforeAll, expect, test, vi } from "vitest"
import { PilotLauncher } from "@/features/agentos/pilot-dialog"
import type { ListConversationItemResource } from "@/features/conversations/schema/resource"

beforeAll(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  notifyManager.setNotifyFunction((notify) => {
    act(notify)
  })
})
afterAll(() => {
  notifyManager.setNotifyFunction((notify) => notify())
  vi.unstubAllGlobals()
})

const interact = vi.hoisted(() => vi.fn())
vi.mock("@/lib/orpc/orpc", () => ({ client: { agentosAPI: { interact } } }))
vi.mock("@/features/ai-agents/hooks/use-ai-agents", () => ({
  useAIAgentSelectOptions: () => ({
    options: [{ label: "Sales", value: "41" }],
    isError: false,
  }),
}))
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

const conversation = {
  id: "23",
  contactId: "7",
  contact: { fullName: "An" },
  contactInboxes: [
    { id: "31", channel: "zaloAccount", inbox: { name: "Staging" } },
  ],
} as ListConversationItemResource
const draft = {
  run_id: "job-1",
  agentos_run_id: "native-1",
  status: "pending",
  can_approve: true,
  text: "approval_required",
  draft: "Confirm at 16:00.",
}

test("opening a draft displays its target and text, then one approval submits only the bound run", async () => {
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const cache = new QueryClient()
  interact.mockResolvedValueOnce(draft).mockResolvedValueOnce({
    ...draft,
    status: "applied",
    receipt: "provider-1",
  })
  interact.mockResolvedValue({
    ...draft,
    status: "applied",
    receipt: "provider-1",
    recent_runs: [
      { run_id: "old-job", request: "Earlier question", status: "answered" },
    ],
  })
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent === label,
    )
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <PilotLauncher conversation={conversation} workspaceId="11" />
        </QueryClientProvider>,
      ),
    )
    expect(interact).not.toHaveBeenCalled()
    await act(async () => button("agentos.title")?.click())
    await vi.waitFor(() => expect(button("agentos.approve")).toBeDefined())
    expect(document.body.textContent).toContain(draft.draft)
    expect(document.body.textContent).toContain("Staging")
    expect(document.body.textContent).toContain("native-1")
    expect(interact.mock.calls[0]?.[0]).toEqual({
      workspaceId: "11",
      conversationId: "23",
      contactInboxId: "31",
      agentId: "41",
      action: "status",
    })
    await act(async () => button("agentos.approve")?.click())
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("provider-1"),
    )
    expect(interact.mock.calls[1]?.[0]).toEqual({
      workspaceId: "11",
      conversationId: "23",
      contactInboxId: "31",
      agentId: "41",
      action: "approve",
      runId: "job-1",
    })
    expect(button("agentos.approve")).toBeUndefined()
    const history = document.querySelector<HTMLSelectElement>(
      'select[aria-label="zaloAccount.historySync.conversationHistory"]',
    )
    expect(history).toBeTruthy()
    interact.mockResolvedValueOnce({
      ...draft,
      run_id: "old-job",
      status: "answered",
      text: "Earlier answer",
    })
    await act(() => {
      if (!history) {
        throw new Error("History selector is missing")
      }
      history.value = "old-job"
      history.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Earlier answer"),
    )
    expect(document.querySelector("textarea")).toBeNull()
    expect(interact).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "status", runId: "old-job" }),
    )
    await act(() => {
      if (!history) {
        throw new Error("History selector is missing")
      }
      history.value = ""
      history.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(document.querySelector("textarea")).toBeTruthy()
  } finally {
    act(() => root.unmount())
    cache.clear()
    host.remove()
  }
})

test.each([
  ["PILOT_MODEL_REQUIRED", "agentos.modelRequired"],
  ["PILOT_CONNECTION_REQUIRED", "agentos.connectionRequired"],
])("the dialog shows setup guidance for %s", async (code, label) => {
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const cache = new QueryClient()
  interact.mockImplementation((input: { action: string }) => {
    if (input.action === "chat") {
      throw Object.assign(new Error("Agent setup is incomplete"), { code })
    }
    return {
      run_id: null,
      status: "empty",
      text: "",
      introduction: "Welcome from Sales",
    }
  })
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <PilotLauncher conversation={conversation} workspaceId="11" />
        </QueryClientProvider>,
      ),
    )
    await act(async () => host.querySelector("button")?.click())
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Welcome from Sales"),
    )
    const field = document.querySelector("textarea")
    if (!field?.form) {
      throw new Error("Missing chat form")
    }
    await act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set?.call(field, "Hello")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(() => {
      field.form?.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      )
    })
    await vi.waitFor(() => expect(document.body.textContent).toContain(label))
  } finally {
    act(() => root.unmount())
    cache.clear()
    host.remove()
  }
})
