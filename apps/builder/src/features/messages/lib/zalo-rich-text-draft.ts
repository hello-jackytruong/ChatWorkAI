import type { ZaloAccountSendContent } from "@chatbotx.io/sdk"
import type { JSONContent } from "@tiptap/react"

export type ZaloRichTextStyle = NonNullable<
  Extract<ZaloAccountSendContent, { kind: "text" }>["styles"]
>[number]

export const zaloRichTextColors = [
  "c_db342e",
  "c_f27806",
  "c_f7b503",
  "c_15a85f",
] as const
export const zaloRichTextSizes = ["f_13", "f_18"] as const
export const zaloRichTextMarks = {
  bold: "b",
  italic: "i",
  underline: "u",
  strike: "s",
} as const
const lineBreak = /\r?\n/u
const lists = { bulletList: "lst_1", orderedList: "lst_2" } as const
const stylesByMark = {
  zaloColor: zaloRichTextColors,
  zaloSize: zaloRichTextSizes,
} as const

export function makeZaloRichTextDocument(text: string): JSONContent {
  return {
    type: "doc",
    content: text.split(lineBreak).map((line) => ({
      type: "paragraph",
      ...(line && { content: [{ type: "text", text: line }] }),
    })),
  }
}

export function readZaloRichTextDocument(document: JSONContent) {
  const styles: ZaloRichTextStyle[] = []
  const lastRangeByStyle = new Map<ZaloRichTextStyle["st"], ZaloRichTextStyle>()
  let text = ""
  let firstParagraph = true

  const apply = (st: ZaloRichTextStyle["st"], start: number, len: number) => {
    if (!len) {
      return
    }
    const last = lastRangeByStyle.get(st)
    if (last && last.start + last.len === start) {
      last.len += len
    } else {
      const range = { st, start, len }
      styles.push(range)
      lastRangeByStyle.set(st, range)
    }
  }

  const visit = (node: JSONContent, list?: "lst_1" | "lst_2") => {
    if (node.type === "paragraph") {
      if (!firstParagraph) {
        text += "\n"
      }
      firstParagraph = false
      const paragraphStart = text.length
      for (const child of node.content ?? []) {
        const value = child.type === "hardBreak" ? "\n" : (child.text ?? "")
        const start = text.length
        text += value
        for (const mark of child.marks ?? []) {
          const style =
            zaloRichTextMarks[mark.type as keyof typeof zaloRichTextMarks] ??
            stylesByMark[mark.type as keyof typeof stylesByMark]?.find(
              (value) => value === mark.attrs?.style,
            )
          if (style) {
            apply(style, start, value.length)
          }
        }
      }
      if (list) {
        apply(list, paragraphStart, text.length - paragraphStart)
      }
      return
    }

    const nextList = lists[node.type as keyof typeof lists] ?? list
    for (const child of node.content ?? []) {
      visit(child, nextList)
    }
  }

  visit(document)
  return {
    text,
    styles: styles.sort((left, right) => left.start - right.start),
  }
}

export function trimZaloRichTextStyles(
  text: string,
  styles: ZaloRichTextStyle[],
) {
  const left = text.length - text.trimStart().length
  const trimmedLength = text.trim().length
  return styles.flatMap(({ st, start, len }) => {
    const offset = Math.max(0, start - left)
    const end = Math.min(trimmedLength, start + len - left)
    return end > offset ? [{ st, start: offset, len: end - offset }] : []
  })
}
