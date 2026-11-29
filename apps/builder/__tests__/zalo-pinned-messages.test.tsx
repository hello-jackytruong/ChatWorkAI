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

it("shows an availability message when Zalo reports a partial pin list without local rows", () => {
  const html = renderToStaticMarkup(
    <ZaloPinnedMessagesStrip items={[]} partial />,
  )
  expect(html).toContain("pinnedMessages.partial")
})

it("shows the locally available attachment kind for a pin without text", () => {
  const html = renderToStaticMarkup(
    <ZaloPinnedMessagesStrip
      items={[{ messageId: "1", preview: null }]}
      previewFor={(id) => (id === "1" ? "Image" : undefined)}
    />,
  )
  expect(html).toContain("Image")
})
