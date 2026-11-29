import {
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterAll, beforeAll, expect, test, vi } from "vitest"
import { WorkspaceAssistant } from "@/features/agentos/workspace-assistant"

const { workspace, approveWorkspaceWrite } = vi.hoisted(() => ({
  workspace: vi.fn(),
  approveWorkspaceWrite: vi.fn(),
}))
vi.mock("@/lib/orpc/orpc", () => ({
  client: { agentosAPI: { workspace, approveWorkspaceWrite } },
}))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { count?: number }) =>
    values?.count ?? key,
  useFormatter: () => ({ number: String }),
}))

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

test("submits within the workspace and shows durably saved chat and tool results", async () => {
  let sent = false
  let threadId = ""
  const request = "How many contacts today?"
  const turn = {
    id: "1",
    request,
    status: "answered",
    text: "There are **42 contacts**.\n\n- Webchat\n- Zalo\n\n<img src=evil>",
    agent_id: "2",
    agent_name: "Operations",
    model_id: "gpt-4o-mini",
    steps: [
      {
        tool: "count_inbound_contacts",
        status: "succeeded",
        result: {
          from: "2026-11-30T00:00:00+07:00",
          to: "2026-11-30T12:00:00+07:00",
          total: 42,
          channels: [{ channel: "webchat", count: 42 }],
        },
      },
    ],
  }
  workspace.mockImplementation((input) => {
    if (input.action === "chat") {
      sent = true
      threadId = input.threadId
    }
    if (input.action === "list") {
      return Promise.resolve({
        threads: sent ? [{ id: threadId, title: request }] : [],
        defaultAgentId: "1",
        agents: [
          { id: "1", name: "Default agent", javisModel: "gpt-4.1-mini" },
          { id: "2", name: "Operations", javisModel: "gpt-4o-mini" },
        ],
      })
    }
    return Promise.resolve({ turns: sent ? [turn] : [] })
  })

  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const screen = () => (
    <QueryClientProvider client={cache}>
      <WorkspaceAssistant workspaceId="11" />
    </QueryClientProvider>
  )
  try {
    await act(async () => root.render(screen()))
    await vi.waitFor(() =>
      expect(host.querySelector('option[value="2"]')).not.toBeNull(),
    )
    const select = host.querySelector("select")
    act(() => {
      if (select) {
        select.value = "2"
        select.dispatchEvent(new Event("change", { bubbles: true }))
      }
    })
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set?.call(textarea, request)
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () =>
      host
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    )
    await vi.waitFor(() => expect(host.textContent).toContain("42 contacts"))
    const accepted = workspace.mock.calls.find(
      ([input]) => input.action === "chat",
    )?.[0]
    expect(accepted).toEqual({
      action: "chat",
      workspaceId: "11",
      threadId: expect.any(String),
      requestId: expect.any(String),
      message: request,
      agentId: "2",
    })
    expect(host.querySelector("article strong")?.textContent).toBe(
      "42 contacts",
    )
    expect(host.querySelector("article ul li")?.textContent).toBe("Webchat")
    expect(host.querySelector("article img")).toBeNull()
    expect(host.querySelector("article")?.textContent).toContain(
      "Operations · gpt-4o-mini",
    )
    expect(host.textContent).toContain("count_inbound_contacts")
    expect(host.querySelector("table")?.textContent).toContain("webchat42")
    expect(host.textContent).toContain("42")

    await act(async () => root.render(null))
    await act(async () => root.render(screen()))
    await vi.waitFor(() => expect(host.textContent).toContain("42 contacts"))
    expect(
      workspace.mock.calls.filter(([input]) => input.action === "chat"),
    ).toHaveLength(1)
  } finally {
    await act(async () => root.unmount())
    cache.clear()
    host.remove()
  }
})

test("a pending MCP change waits for a click and sends only the persisted proposal IDs", async () => {
  const turn = {
    id: "turn-1",
    request: "Create a VIP tag",
    status: "answered",
    text: "Please review the change",
    steps: [
      {
        id: "step-1",
        tool: "tags_create",
        status: "pending",
        result: { proposed: { name: "VIP" } },
      },
    ],
  }
  workspace.mockImplementation(async ({ action }) =>
    action === "list"
      ? { threads: [{ id: "thread-1", title: turn.request }] }
      : { turns: [turn] },
  )
  approveWorkspaceWrite.mockResolvedValue({ status: "succeeded" })
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <WorkspaceAssistant workspaceId="11" />
        </QueryClientProvider>,
      ),
    )
    await vi.waitFor(() =>
      expect(host.textContent).toContain("agentos.workspace.approveChange"),
    )
    expect(approveWorkspaceWrite).not.toHaveBeenCalled()
    const confirm = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "agentos.workspace.approveChange",
    )
    await act(async () => confirm?.click())
    expect(approveWorkspaceWrite).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "11",
      threadId: "thread-1",
      turnId: "turn-1",
      stepId: "step-1",
    })
  } finally {
    await act(async () => root.unmount())
    cache.clear()
    host.remove()
  }
})

test("opens a linked thread and shows its ID and permalink", async () => {
  const id = "46aa3a25-533d-4592-bf29-2737dbac15f5"
  workspace.mockImplementation(async ({ action }) =>
    action === "list" ? { threads: [] } : { turns: [] },
  )
  const cache = new QueryClient()
  const host = document.createElement("div")
  const root = createRoot(host)
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <WorkspaceAssistant initialThreadId={id} workspaceId="11" />
        </QueryClientProvider>,
      ),
    )
    await vi.waitFor(() =>
      expect(workspace).toHaveBeenCalledWith({
        action: "history",
        workspaceId: "11",
        threadId: id,
      }),
    )
    expect(
      host.querySelector(`a[href="?thread=${id}"]`)?.textContent,
    ).toContain(id)
    expect(
      host.querySelector('button[aria-label="actions.copyId"]'),
    ).not.toBeNull()
  } finally {
    await act(async () => root.unmount())
    cache.clear()
  }
})
