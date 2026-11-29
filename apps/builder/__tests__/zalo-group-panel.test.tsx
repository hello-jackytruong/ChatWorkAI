import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { NextIntlClientProvider } from "next-intl"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import messages from "../messages/en.json"

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  groupQuery: vi.fn(),
  roster: vi.fn(),
}))
vi.mock("@/features/tags/provider/tag-hook", () => ({
  useTags: () => ({ data: [{ id: "123456789", name: "Customer support" }] }),
}))
vi.mock("../src/features/zalo-accounts/queries/use-group-inbox", () => ({
  useZaloGroupInbox: () => mocks.groupQuery(),
  useInvalidateZaloGroupInbox: () => vi.fn(),
  zaloGroupInboxKey: (
    workspaceId: string,
    audience: { accountId: string; groupId: string },
  ) => ["zalo-group-inbox", workspaceId, audience.accountId, audience.groupId],
}))
vi.mock("../src/features/zalo-accounts/actions/group-inbox.action", () => ({
  listZaloGroupInboxMembersAction: mocks.roster,
  updateZaloGroupTagAction: vi.fn(),
}))
vi.mock(
  "../src/features/zalo-accounts/components/zalo-group-administration-sheet",
  () => ({ ZaloGroupAdministrationSheet: () => null }),
)
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ execute: mocks.execute, isPending: false }),
}))

import { ZaloGroupPanel } from "../src/features/zalo-accounts/components/zalo-group-panel"

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.clearAllMocks()
  mocks.groupQuery.mockReturnValue({
    data: { group: { name: "Team", accessible: true }, tags: [] },
  })
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

it("shows exact account-native and ChatbotX tag provenance from the group panel data", async () => {
  mocks.groupQuery.mockReturnValue({
    data: {
      group: { name: "Team" },
      tags: [
        { id: "77", name: "Native support" },
        { id: "88", name: "Local support" },
      ],
      nativeTagIds: ["77"],
    },
  })
  await act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ZaloGroupPanel
          audience={{
            kind: "zaloAccountGroup",
            accountId: "a",
            groupId: "g",
            providerGroupId: "pg",
          }}
          conversationId="conversation-1"
          workspaceId="w"
        />
      </NextIntlClientProvider>,
    ),
  )
  const buttons = Array.from(host.querySelectorAll("button"))
  expect(
    buttons.find((button) => button.textContent?.includes("Native support"))
      ?.textContent,
  ).toContain("Zalo label")
  expect(
    buttons.find((button) => button.textContent?.includes("Local support"))
      ?.textContent,
  ).toContain("ChatbotX tag")
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it("shows the selected tag name while submitting its ID", async () => {
  await act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ZaloGroupPanel
          audience={{
            kind: "zaloAccountGroup",
            accountId: "a",
            groupId: "g",
            providerGroupId: "pg",
          }}
          conversationId="conversation-1"
          workspaceId="w"
        />
      </NextIntlClientProvider>,
    ),
  )
  const trigger = host.querySelector<HTMLButtonElement>('[role="combobox"]')
  if (!trigger) {
    throw new Error("Tag selector trigger not found")
  }
  await act(async () => trigger.click())
  const option = document.querySelector<HTMLElement>('[role="option"]')
  if (!option) {
    throw new Error("Tag option not found")
  }
  expect(option.textContent).toContain("Customer support")
  await act(async () => option.click())
  expect(trigger.textContent).toContain("Customer support")
  expect(trigger.textContent).not.toContain("123456789")
  const add = Array.from(host.querySelectorAll("button")).find(
    (button) => button.textContent === messages.actions.add,
  )
  if (!add) {
    throw new Error("Add tag button not found")
  }
  await act(async () => add.click())
  expect(mocks.execute).toHaveBeenCalledWith(
    expect.objectContaining({
      groupId: "g",
      tagId: "123456789",
      assigned: true,
    }),
  )
})

it("loads the read-only roster only after opening it and keeps unknown counts distinct from zero", async () => {
  mocks.roster.mockResolvedValue({
    data: {
      members: [{ uid: "1001", name: "Linh", role: "member" }],
      visibility: "visible",
      complete: false,
    },
  })
  const client = new QueryClient()
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={messages}>
          <ZaloGroupPanel
            audience={{
              kind: "zaloAccountGroup",
              accountId: "a",
              groupId: "g",
              providerGroupId: "pg",
            }}
            conversationId="conversation-1"
            workspaceId="w"
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    ),
  )
  expect(host.textContent).not.toContain("Group · 0")
  expect(host.textContent).not.toContain("Members · 0")
  expect(mocks.roster).not.toHaveBeenCalled()
  const trigger = Array.from(host.querySelectorAll("button")).find(
    (button) =>
      button.textContent === messages.zaloAccount.groupAdministration.members,
  )
  expect(trigger).toBeDefined()
  await act(async () => trigger?.click())
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Linh")
    expect(host.textContent).toContain(
      messages.zaloAccount.groupAdministration.membersPartial,
    )
  })
  expect(mocks.roster).toHaveBeenCalledExactlyOnceWith("w", "a", {
    groupId: "g",
    conversationId: "conversation-1",
  })
  client.clear()
})

it.each([
  ["🔥 Đội bán hàng", "Đ"],
  ["👩‍💻 Équipe", "É"],
  ["✨ A\u0301nh sáng", "Á"],
  ["🔥 ✨", ""],
])("shows the group avatar fallback for %s while preserving the group name", async (name, initial) => {
  mocks.groupQuery.mockReturnValue({
    data: {
      group: { name, avatarUrl: "https://example.invalid/broken.png" },
      tags: [],
    },
  })
  await act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ZaloGroupPanel
          audience={{
            kind: "zaloAccountGroup",
            accountId: "a",
            groupId: "g",
            providerGroupId: "pg",
          }}
          conversationId="conversation-1"
          workspaceId="w"
        />
      </NextIntlClientProvider>,
    ),
  )
  expect(host.querySelector("h3")?.textContent).toBe(name)
  const fallback = host.querySelector('[data-slot="avatar-fallback"]')
  expect(fallback?.textContent).toBe(initial)
  if (!initial) {
    expect(fallback?.querySelector("svg.lucide-users-round")).not.toBeNull()
  }
})
