import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  readZaloRichTextDocument,
  trimZaloRichTextStyles,
} from "@/features/messages/lib/zalo-rich-text-draft"

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
vi.mock("@/features/messages/actions/zalo-composer-capability.action", () => ({
  getZaloComposerCapabilityAction: vi.fn(async () => ({
    data: { enabled: true },
  })),
}))
vi.mock("@/features/media-library/components/media-library-trigger", () => ({
  MediaLibraryTrigger: () => null,
}))
vi.mock("@/features/messages/components/zalo-sticker-picker", () => ({
  ZaloStickerPicker: () => null,
}))
vi.mock("@/features/messages/components/zalo-contact-card-picker", () => ({
  ZaloContactCardPicker: () => null,
}))
vi.mock("@/features/messages/components/zalo-voice-recorder", () => ({
  ZaloVoiceRecorder: () => null,
}))

const { ZaloComposer } = await import(
  "@/features/messages/components/zalo-composer"
)
const initialDraft = {
  text: "  Hi 🙂 @Linh today  ",
  mentions: [{ uid: "123", offset: 8, length: 5 }],
}
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => document.body.getClientRects()
    Range.prototype.getBoundingClientRect = () =>
      document.body.getBoundingClientRect()
  }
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

const button = (label: string) =>
  Array.from(host.querySelectorAll("button")).find(
    (candidate) =>
      candidate.textContent?.trim() === label ||
      candidate.getAttribute("aria-label") === label,
  )

test("formats the selected UTF-16 range in the main editor and preserves mentions through undo, redo and send", async () => {
  const send = vi.fn(() => true)
  const editorSlot = document.createElement("div")
  host.append(editorSlot)
  const composerActions = document.createElement("div")
  host.append(composerActions)
  const actionRoot = createRoot(composerActions)
  await act(() => {
    actionRoot.render(
      <QueryClientProvider client={client}>
        <ZaloComposer
          conversationId="2"
          draft={initialDraft}
          editorSlot={editorSlot}
          getSelection={() => ({ start: 5, end: 7 })}
          inboxId="3"
          onSend={send}
          workspaceId="1"
        />
      </QueryClientProvider>,
    )
  })
  const richTextLabel = "miniApps.components.RichText"
  await vi.waitFor(() => expect(button(richTextLabel)).toBeDefined())
  expect(host.querySelector('[contenteditable="true"]')).toBeNull()
  await act(async () => button(richTextLabel)?.click())

  await vi.waitFor(() => {
    expect(host.querySelector('[contenteditable="true"]')).not.toBeNull()
  })
  const editor = host.querySelector<HTMLElement>('[contenteditable="true"]')
  expect(editorSlot.contains(editor)).toBe(true)
  const textNode = editor?.querySelector("p")?.firstChild
  expect(textNode?.textContent).toBe(initialDraft.text)
  if (!(editor && textNode)) {
    throw new Error("Rich text editor is unavailable")
  }
  act(() => {
    editor.focus()
    const range = document.createRange()
    range.setStart(textNode, 5)
    range.setEnd(textNode, 7)
    const selection = document.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event("selectionchange"))
  })
  const bold = "dynamicImages.editor.bold"
  await vi.waitFor(() => expect(button(bold)?.disabled).toBe(false))
  await act(async () => button(bold)?.click())
  expect(editor.querySelector("strong")?.textContent).toBe("🙂")
  await act(async () => button("actions.undo")?.click())
  expect(editor.querySelector("strong")).toBeNull()
  await act(async () => button("actions.redo")?.click())
  expect(editor.querySelector("strong")?.textContent).toBe("🙂")

  await act(async () => button("actions.send")?.click())
  expect(send).toHaveBeenCalledWith(
    {
      zaloAccountContent: {
        kind: "text",
        text: "Hi 🙂 @Linh today",
        urgency: 0,
        styles: [{ st: "b", start: 3, len: 2 }],
        mentions: [{ uid: "123", offset: 6, length: 5 }],
      },
    },
    initialDraft.text,
  )
  act(() => actionRoot.unmount())
})

test("keeps overlapping styles and native list lines in plain-text order", () => {
  const { text, styles } = readZaloRichTextDocument({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: " 😀",
            marks: [
              { type: "bold" },
              { type: "zaloColor", attrs: { style: "c_db342e" } },
            ],
          },
          { type: "text", text: "A", marks: [{ type: "bold" }] },
        ],
      },
      {
        type: "orderedList",
        content: ["Một", "Hai"].map((line) => ({
          type: "listItem",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: line,
                  marks: [{ type: "zaloSize", attrs: { style: "f_18" } }],
                },
              ],
            },
          ],
        })),
      },
    ],
  })

  expect(text.trim()).toBe("😀A\nMột\nHai")
  expect(trimZaloRichTextStyles(text, styles)).toEqual([
    { st: "b", start: 0, len: 3 },
    { st: "c_db342e", start: 0, len: 2 },
    { st: "f_18", start: 4, len: 3 },
    { st: "lst_2", start: 4, len: 3 },
    { st: "f_18", start: 8, len: 3 },
    { st: "lst_2", start: 8, len: 3 },
  ])
})
