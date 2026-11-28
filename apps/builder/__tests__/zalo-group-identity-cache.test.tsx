// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { useZaloGroupIdentities } from "../src/features/zalo-accounts/queries/use-group-identities"

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock("@/features/zalo-accounts/actions/group-inbox.action", () => ({
  listZaloGroupSenderIdentitiesAction: lookup,
}))

const senders = Array.from({ length: 20 }, (_, index) => ({
  uid: String(index + 200),
  messageId: String(index + 300),
  createdAt: "2026-11-28T05:00:00.000Z",
}))
function Reader({
  accountId,
  groupId,
}: {
  accountId: string
  groupId: string
}) {
  const identities = useZaloGroupIdentities(
    "1",
    { accountId, groupId, conversationId: groupId },
    [...senders, ...senders],
  )
  return <p>{identities.get("200")?.avatarUrl}</p>
}

it("batches repeated senders and discards a retired group request", async () => {
  let settle: (value: unknown) => void = () => undefined
  lookup
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve
        }),
    )
    .mockResolvedValueOnce({ data: [{ uid: "200", avatarUrl: "new" }] })
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement("div")
  const root = createRoot(host)
  const client = new QueryClient()
  const show = (accountId: string, groupId: string) => {
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Reader accountId={accountId} groupId={groupId} />
          <Reader accountId={accountId} groupId={groupId} />
        </QueryClientProvider>,
      ),
    )
  }

  try {
    show("2", "3")
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1))
    expect(lookup).toHaveBeenCalledWith("1", "2", {
      groupId: "3",
      conversationId: "3",
      senders,
    })
    show("4", "5")
    await vi.waitFor(() => expect(host.textContent).toBe("newnew"))
    await act(async () => settle({ data: [{ uid: "200", avatarUrl: "old" }] }))
    expect(host.textContent).toBe("newnew")
    expect(lookup).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
    client.clear()
  }
})
