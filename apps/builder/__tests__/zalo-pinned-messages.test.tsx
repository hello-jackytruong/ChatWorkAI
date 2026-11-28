import { renderToStaticMarkup } from "react-dom/server"
import { expect, it, vi } from "vitest"
import { ZaloPinnedMessagesStrip } from "@/features/messages/components/zalo-pinned-messages"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/features/zalo-accounts/actions/group-inbox.action", () => ({
  listZaloGroupInboxPinnedMessagesAction: vi.fn(),
}))

it("omits the pinned strip when no accessible messages are pinned", () => {
  expect(renderToStaticMarkup(<ZaloPinnedMessagesStrip items={[]} />)).toBe("")
})

it("shows the lead pinned preview and the number of additional pins without interpreting previews as HTML", () => {
  const html = renderToStaticMarkup(
    <ZaloPinnedMessagesStrip
      items={[
        { messageId: "1", preview: "Update <title>" },
        { messageId: "2", preview: null },
      ]}
      partial
    />,
  )
  expect(html).toContain("Update &lt;title&gt;")
  expect(html).toContain("+1")
  expect(html).toContain("pinnedMessages.partial")
})
