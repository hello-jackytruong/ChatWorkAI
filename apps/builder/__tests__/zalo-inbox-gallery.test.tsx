import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { AttachmentResource } from "@/features/attachments/schema/resource"
import { ZaloAlbumBubble } from "@/features/messages/components/zalo-album-bubble"
import type { MessageResourceWithRelations } from "@/features/messages/schema/resource"

vi.mock("next-intl", () => ({
  useTranslations:
    () => (key: string, values?: { current?: number; total?: number }) =>
      values?.current ? `${key} ${values.current}/${values.total}` : key,
}))
vi.mock("@/features/attachments/utils", () => ({
  useAttachmentSource: (attachment?: AttachmentResource) => ({
    url: attachment?.url,
    onError: () => undefined,
  }),
}))
vi.mock("@/features/messages/components/message-item", () => ({
  RenderImageGridItem: () => null,
}))

const assetUrl = (id: string) => `https://storage.example.test/${id}.jpg`
const image = (id: string) =>
  ({
    id,
    fileType: "image",
    name: id,
    originPath: `originals/${id}.jpg`,
    thumbnailPath: assetUrl(`preview-${id}`),
    url: assetUrl(id),
  }) as AttachmentResource

function message(id: string, attachments: AttachmentResource[] = [image(id)]) {
  return {
    id,
    attachments,
    messageType: "incoming",
    text: "Album caption",
    createdAt: new Date("2026-04-17T10:30:00Z"),
  } as MessageResourceWithRelations
}

let root: Root
let container: HTMLDivElement
beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const render = (items: MessageResourceWithRelations[]) => {
  act(() => {
    root.render(
      <ZaloAlbumBubble
        items={items}
        renderActions={(item) => <button type="button">{item.id}</button>}
      />,
    )
  })
}

const tile = (id: string) =>
  container.querySelector<HTMLButtonElement>(
    `button[data-attachment-id="${id}"]`,
  )

describe("Zalo Inbox image gallery", () => {
  test("places the provider album, captions and final timestamp in one surface", () => {
    render([message("first"), { ...message("second"), text: "Second caption" }])

    const surface = container.querySelector('[data-slot="zalo-photo-bubble"]')
    expect(surface?.contains(tile("first"))).toBe(true)
    expect(surface?.contains(tile("second"))).toBe(true)
    const caption = surface?.querySelector('[data-slot="zalo-photo-caption"]')
    expect(caption?.textContent).toContain("Second caption")
    expect(
      surface
        ?.querySelectorAll(
          'button[data-attachment-id], [data-slot="zalo-photo-caption"]',
        )
        .item(2),
    ).toBe(caption)
    expect(caption?.contains(surface?.querySelector("time") ?? null)).toBe(true)
  })

  test.each([
    1, 2, 3, 4, 5, 9, 11,
  ])("previews at most nine of %i ordered images without requesting originals", (count) => {
    render(Array.from({ length: count }, (_, index) => message(`m${index}`)))

    const previews = Array.from(
      container.querySelectorAll("button[data-attachment-id]"),
    )
    expect(
      previews.map((node) => node.getAttribute("data-attachment-id")),
    ).toEqual(
      Array.from({ length: Math.min(count, 9) }, (_, index) => `m${index}`),
    )
    expect(container.querySelector(`img[src="${assetUrl("m0")}"]`)).toBeNull()
    expect(container.textContent).toContain("Album caption")

    if (count > 9) {
      const expand = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.includes(`+${count - 9}`),
      )
      expect(expand).toBeDefined()
      act(() => expand?.click())
      expect(
        document.querySelector(`[role="dialog"] img[src="${assetUrl("m9")}"]`),
      ).not.toBeNull()
    }
  })

  test("closes the selected image viewer when its message is recalled", () => {
    const items = [message("batch", [image("first"), image("second")])]
    render(items)

    expect(tile("second")).not.toBeNull()
    act(() => tile("second")?.click())
    const dialog = document.querySelector('[role="dialog"]')
    expect(
      dialog?.querySelector(`img[src="${assetUrl("second")}"]`),
    ).not.toBeNull()
    act(() => {
      dialog?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      )
    })
    expect(
      dialog?.querySelector(`img[src="${assetUrl("first")}"]`),
    ).not.toBeNull()

    render([{ ...items[0], deletedAt: new Date(), attachments: [] }])
    expect(document.querySelector('[role="dialog"][data-open]')).toBeNull()
    expect(document.querySelector('[role="dialog"] img')).toBeNull()
  })
})
