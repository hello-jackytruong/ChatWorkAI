import aliases from "./zalo-emoji-aliases.json"

export const zaloEmojiAliases: readonly string[] = aliases

const aliasIndexes = new Map(aliases.map((alias, index) => [alias, index]))
const escapePattern = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
const aliasPattern = [...aliases]
  .sort((left, right) => right.length - left.length)
  .map(escapePattern)
  .join("|")

// URLs and addresses form a single token, including aliases in their paths.
const protectedPattern = String.raw`(?:[a-z][\w+.-]*:\/\/|www\.)[^\s<>]+|[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}|(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}[^\s<>]*`
const tokenPattern = new RegExp(
  `(${protectedPattern})|(${aliasPattern})`,
  "giu",
)
const beforeBoundary = /(?:^|[\s([{]|\p{Extended_Pictographic}|\uFE0F)$/u
const afterBoundary = /^(?:$|[\s,!.?@]|\p{Extended_Pictographic})/u

const ENDS_WITH_SPACE = /\s$/u
const STARTS_WITH_SPACE = /^\s/u

export function findZaloEmoji(
  text: string,
  protectedRanges: readonly { offset: number; length: number }[] = [],
) {
  const candidates = Array.from(text.matchAll(tokenPattern), (match) => {
    const [, protectedToken, raw] = match
    return protectedToken || !raw
      ? []
      : [{ raw, index: match.index, alias: raw.toLowerCase() }]
  }).flat()
  const starts = new Set(candidates.map(({ index }) => index))
  const ends = new Set(candidates.map(({ index, raw }) => index + raw.length))
  return candidates.filter(({ index, raw }) => {
    const end = index + raw.length
    return (
      (ends.has(index) ||
        beforeBoundary.test(text.slice(Math.max(0, index - 2), index))) &&
      (starts.has(end) || afterBoundary.test(text.slice(end, end + 2))) &&
      !protectedRanges.some(
        ({ offset, length }) => index < offset + length && end > offset,
      )
    )
  })
}

export function zaloEmojiPosition(alias: string) {
  const index = aliasIndexes.get(alias)
  if (index === undefined) {
    return
  }
  return `${((index % 10) / 9) * 100}% ${(Math.floor(index / 10) / 8) * 100}%`
}

export function insertZaloEmojiAlias(
  value: string,
  before: string,
  after: string,
) {
  if (!aliasIndexes.has(value)) {
    return value
  }
  return `${before && !ENDS_WITH_SPACE.test(before) ? " " : ""}${value}${after && !STARTS_WITH_SPACE.test(after) ? " " : ""}`
}
