import type { CSSProperties } from "react"
import { findZaloEmoji, zaloEmojiPosition } from "../lib/zalo-emoji"
import "./zalo-emoji.css"

export function ZaloEmojiArtwork({
  alias,
  raw = alias,
}: {
  alias: string
  raw?: string
}) {
  return (
    <span
      aria-label={raw}
      className="zalo-chat-emoji"
      data-zalo-emoji={alias}
      role="img"
      style={
        { "--zalo-emoji-position": zaloEmojiPosition(alias) } as CSSProperties
      }
    >
      {raw}
    </span>
  )
}

export function ZaloEmojiText({ text }: { text: string }) {
  const matches = findZaloEmoji(text)
  if (!matches.length) {
    return text
  }
  let cursor = 0
  return [
    ...matches.flatMap(({ alias, index, raw }) => {
      const plain = text.slice(cursor, index)
      cursor = index + raw.length
      return [plain, <ZaloEmojiArtwork alias={alias} key={index} raw={raw} />]
    }),
    text.slice(cursor),
  ]
}
