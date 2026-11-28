import { zaloAccountRichContentSchema } from "@chatbotx.io/sdk"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it, vi } from "vitest"
import { ZaloRichCard } from "@/features/messages/components/zalo-rich-card"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const interactiveControl = /<(?:button|input|a)\b/

it("renders a closed Zalo poll as a plain question and options with no voting controls", () => {
  const content = zaloAccountRichContentSchema.parse({
    kind: "poll",
    title: "Where should we meet?",
    options: ["Hà Nội", "<Đà Nẵng>"],
    closed: true,
  })
  if (content.kind !== "poll") {
    throw new Error("Expected a Zalo poll summary")
  }
  const html = renderToStaticMarkup(<ZaloRichCard content={content} />)
  expect(html).toContain("Where should we meet?")
  expect(html).toContain("closed")
  expect(html).toContain("Hà Nội")
  expect(html).toContain("&lt;Đà Nẵng&gt;")
  expect(html).not.toMatch(interactiveControl)
})
