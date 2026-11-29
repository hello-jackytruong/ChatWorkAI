import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { AttachmentResource } from "@/features/attachments/schema/resource"
import { ZaloAlbumBubble } from "@/features/messages/components/zalo-album-bubble"
import type { SaveZaloGalleryImages } from "@/features/messages/components/zalo-image-gallery"
import { buildZaloConversationRows } from "@/features/messages/lib/zalo-conversation-rows"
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
    mimeType: "image/jpeg",
    name: id,
    originPath: `originals/${id}.jpg`,
    thumbnailPath: assetUrl(`preview-${id}`),
    url: assetUrl(id),
  }) as AttachmentResource

function message(id: string, attachments: AttachmentResource[] = [image(id)]) {
  return {
    id,
    contactInboxId: "zalo",
    conversationId: "conversation",
    workspaceId: "workspace",
    sourceId: `za:account:user:thread:${id}`,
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

const render = (
  items: MessageResourceWithRelations[],
  saveImages?: SaveZaloGalleryImages,
) => {
  act(() => {
    root.render(
      <ZaloAlbumBubble
        items={items}
        renderActions={(item, onReply) => (
          <button onClick={onReply} type="button">
            {item.id}
          </button>
        )}
        saveImages={saveImages}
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
    1, 2, 4, 6, 9, 12,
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

  test.each([
    "incoming",
    "outgoing",
  ] as const)("%s galleries keep the same compact layout for both album forms", (messageType) => {
    for (const count of [1, 2, 4, 6, 9, 12]) {
      const ordered = Array.from({ length: count }, (_, index) =>
        image(`image-${index}`),
      )
      const oneMessage = { ...message("batch", ordered), messageType }
      const providerEvents = ordered.map((attachment, index) => ({
        ...message(`event-${index}`, [attachment]),
        messageType,
        contentAttributes: {
          zaloAccount: {
            album: { layoutId: "layout", index, itemCount: Math.max(2, count) },
          },
        },
      }))
      const reversed = [...providerEvents].reverse()
      const rows = buildZaloConversationRows(
        [...reversed, { ...reversed[0], id: "duplicate-row" }],
        new Set(["zalo"]),
      )
      expect(rows).toHaveLength(1)
      for (const items of [[oneMessage], rows[0].items]) {
        render(items)
        const surface = container.querySelector(
          '[data-slot="zalo-photo-bubble"]',
        )
        expect(surface?.classList.contains("w-72")).toBe(true)
        expect(surface?.classList.contains("max-w-full")).toBe(true)
        expect(
          surface
            ?.querySelector(".grid")
            ?.classList.contains(
              ["grid-cols-1", "grid-cols-2", "grid-cols-3"][
                Number(count > 1) + Number(count >= 6)
              ],
            ),
        ).toBe(true)
        expect(
          Array.from(
            surface?.querySelectorAll("[data-attachment-id]") ?? [],
          ).map((node) => node.getAttribute("data-attachment-id")),
        ).toEqual(ordered.slice(0, 9).map(({ id }) => id))
        expect(surface?.querySelectorAll("time")).toHaveLength(1)
        expect(
          surface?.querySelectorAll("[data-slot='zalo-photo-caption'] p"),
        ).toHaveLength(1)
      }
    }
  })

  test("keeps partial provider albums ordered and consecutive IDs separate", () => {
    const makePart = (layoutId: string, index: number) => ({
      ...message(`${layoutId}-${index}`),
      contentAttributes: {
        zaloAccount: { album: { layoutId, index, itemCount: 6 } },
      },
    })
    const rows = buildZaloConversationRows(
      [makePart("first", 5), makePart("second", 0), makePart("first", 2)],
      new Set(["zalo"]),
    )
    expect(rows.map(({ items }) => items.map(({ id }) => id))).toEqual([
      ["first-2", "first-5"],
      ["second-0"],
    ])
  })

  test("recovers the insertion order of composer photos fetched out of order", () => {
    const photoIds = Array.from({ length: 6 }, (_, index) =>
      String(1_250_000_000_000_000 + index),
    )
    render([
      {
        ...message("composer-album", [...photoIds].reverse().map(image)),
        messageType: "outgoing",
      },
    ])
    expect(
      Array.from(container.querySelectorAll("[data-attachment-id]")).map(
        (element) => element.getAttribute("data-attachment-id"),
      ),
    ).toEqual(photoIds)
  })

  test("uses the thumbnail of a tall single image without fetching the original", () => {
    const tall = { ...image("tall"), width: 120, height: 1000 }
    render([
      {
        ...message("tall", [tall]),
        contentAttributes: {
          zaloAccount: {
            mediaResources: [
              { attachmentId: "tall", role: "thumbnail", state: "stored" },
            ],
          },
        },
      },
    ])
    expect(tile("tall")?.style.aspectRatio).toBe("0.12")
    expect(
      tile("tall")?.querySelector(`img[src="${assetUrl("preview-tall")}"]`),
    ).not.toBeNull()
    expect(
      tile("tall")?.querySelector(`img[src="${assetUrl("tall")}"]`),
    ).toBeNull()
  })

  test("saves a chosen subset, retries only failures, then saves the rest of the album", async () => {
    const save = vi
      .fn<SaveZaloGalleryImages>()
      .mockImplementation(async (targets) =>
        targets.map(({ attachmentId }) => ({ attachmentId, status: "saved" })),
      )
      .mockResolvedValueOnce([
        { attachmentId: "first", status: "saved" },
        { attachmentId: "second", status: "failed" },
      ])
    render(
      [message("batch", [image("first"), image("second"), image("third")])],
      save,
    )
    expect(container.textContent).not.toContain("mediaLibrary.savePhoto")
    expect(container.textContent).not.toContain("mediaLibrary.saveAllPhotos")
    expect(container.textContent).not.toContain("mediaLibrary.selectPhotos")
    expect(save).not.toHaveBeenCalled()
    act(() => tile("first")?.click())
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    const clickButton = async (text: string) => {
      const button = Array.from(dialog?.querySelectorAll("button") ?? []).find(
        (item) => item.textContent === text,
      )
      expect(button).toBeDefined()
      await act(async () => button?.click())
    }
    await clickButton("mediaLibrary.selectPhotos")
    await clickButton("mediaLibrary.select")
    act(() => {
      dialog
        ?.querySelector<HTMLButtonElement>(
          '[aria-label="miniApps.view.nextImage"]',
        )
        ?.click()
    })
    await clickButton("mediaLibrary.select")
    await clickButton("mediaLibrary.saveSelectedPhotos")
    await clickButton("mediaLibrary.retryFailedPhotos")
    await clickButton("actions.cancel")
    await clickButton("mediaLibrary.saveAllPhotos")
    expect(
      save.mock.calls.map(([targets]) =>
        targets.map(({ attachmentId }) => attachmentId),
      ),
    ).toEqual([["first", "second"], ["second"], ["third"]])
    expect(
      save.mock.calls
        .flatMap(([targets]) => targets)
        .every(({ messageId }) => messageId === "batch"),
    ).toBe(true)
  })

  test("opens the fifth photo and keeps its message actions and attachment identity when the original is saved", () => {
    const photos = Array.from({ length: 6 }, (_, index) =>
      message(`photo-${index + 1}`),
    )
    render(photos)
    act(() => tile("photo-5")?.click())
    const dialog = document.querySelector('[role="dialog"]')
    expect(
      dialog?.querySelector(`img[src="${assetUrl("photo-5")}"]`),
    ).not.toBeNull()
    expect(
      Array.from(dialog?.querySelectorAll("button") ?? []).some(
        (button) => button.textContent === "photo-5",
      ),
    ).toBe(true)
    expect(dialog?.textContent).toContain("5 / 6")

    const archived = photos.map((photo) => ({
      ...photo,
      attachments: photo.attachments?.map((attachment) => ({
        ...attachment,
        url: assetUrl(`archived-${attachment.id}`),
      })),
    })) as MessageResourceWithRelations[]
    render(archived)
    expect(
      dialog?.querySelector(`img[src="${assetUrl("archived-photo-5")}"]`),
    ).not.toBeNull()
    expect(dialog?.textContent).toContain("5 / 6")
    const reply = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "photo-5",
    )
    act(() => reply?.click())
    expect(document.querySelector('[role="dialog"][data-open]')).toBeNull()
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
