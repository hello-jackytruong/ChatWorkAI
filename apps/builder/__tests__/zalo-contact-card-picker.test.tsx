// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { NextIntlClientProvider } from "next-intl"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import en from "../messages/en.json"
import { ZaloContactCardPicker } from "../src/features/messages/components/zalo-contact-card-picker"

const { list } = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock("@/features/messages/actions/zalo-composer-capability.action", () => ({
  listZaloComposerContactCardsAction: list,
}))

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
let client: QueryClient
const onSend = vi.fn(() => true)

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  list.mockReset()
  onSend.mockClear()
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient()
})

afterEach(() => {
  act(() => root.unmount())
  client.clear()
  host.remove()
})

function show(inboxId: string) {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <ZaloContactCardPicker
            conversationId="2"
            inboxId={inboxId}
            onCancel={vi.fn()}
            onSend={onSend}
            workspaceId="1"
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    ),
  )
}

function button(text: string) {
  return Array.from(host.querySelectorAll("button")).find(
    (element) =>
      (element.getAttribute("aria-label") ?? element.textContent?.trim()) ===
      text,
  )
}

async function click(text: string) {
  await vi.waitFor(() => expect(button(text)?.disabled).toBe(false))
  await act(async () => button(text)?.click())
}

it("disambiguates identical names, paginates and sends only the selected peer without a phone", async () => {
  list
    .mockResolvedValueOnce({
      data: {
        contacts: [
          { uid: "101", name: "Linh", phoneNumber: "999999999" },
          { uid: "102", name: "Linh" },
        ],
        nextCursor: "20",
      },
    })
    .mockResolvedValueOnce({
      data: { contacts: [{ uid: "103", name: "Thu" }] },
    })
  show("3")
  await click("Load more")
  expect(list).toHaveBeenNthCalledWith(2, "1", "2", {
    inboxId: "3",
    query: "",
    cursor: "20",
  })
  expect(host.textContent).not.toContain("999999999")
  await click("Linh (102)")
  await click("Send")
  expect(onSend).toHaveBeenCalledWith({
    zaloAccountContent: { kind: "contactCard", userId: "102" },
  })
})

it("drops the old Inbox selection and pending results when the account changes", async () => {
  let settle: (value: unknown) => void = () => undefined
  list
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve
        }),
    )
    .mockResolvedValueOnce({ data: { contacts: [] } })
  show("3")
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
  show("4")
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  await act(async () =>
    settle({ data: { contacts: [{ uid: "101", name: "Linh" }] } }),
  )
  expect(host.textContent).not.toContain("Linh")
  expect(button("Send")?.disabled).toBe(true)
})
