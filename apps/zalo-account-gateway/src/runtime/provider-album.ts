import { zaloAccountAlbumSchema } from "@chatbotx.io/sdk"
import {
  asNonEmptyString,
  asObject,
  parseObject,
  providerNumber,
} from "./provider-content"

const consistentValue = <T>(
  sources: Record<string, unknown>[],
  keys: string[],
  normalize: (input: unknown) => T | undefined,
): T | undefined => {
  let result: T | undefined
  for (const source of sources) {
    for (const key of keys) {
      if (source[key] === undefined) {
        continue
      }
      const value = normalize(source[key])
      if (value === undefined || (result !== undefined && result !== value)) {
        return
      }
      result = value
    }
  }
  return result
}

export const readProviderAlbum = (
  data: Record<string, unknown> | undefined,
  photo: Record<string, unknown>,
) => {
  const extension = parseObject(asObject(data?.propertyExt)?.ext)
  const sources = [
    data,
    photo,
    parseObject(photo.params),
    parseObject(photo.param),
    extension,
  ].flatMap((source) =>
    source
      ? [
          source,
          parseObject(source.groupMediaMsg),
          parseObject(parseObject(source.extMsgProp)?.groupMediaMsg),
        ].filter(
          (entry): entry is Record<string, unknown> => entry !== undefined,
        )
      : [],
  )
  const flagKeys = ["isGroupLayout", "is_group_layout"]
  const hasFlag = sources.some((source) =>
    flagKeys.some((key) => source[key] !== undefined),
  )
  const hasNativeParams = sources.some((source) =>
    ["group_layout_id", "id_in_group", "total_item_in_group"].some(
      (key) => source[key] !== undefined,
    ),
  )
  if (
    (hasFlag || hasNativeParams) &&
    consistentValue(sources, flagKeys, (value) =>
      value === true || value === 1 || value === "1" ? true : undefined,
    ) !== true
  ) {
    return
  }
  const layoutId = consistentValue(
    sources,
    ["groupLayoutId", "group_layout_id"],
    (value) => asNonEmptyString(value, 200),
  )
  // Both names represent a zero-based position in the provider layout.
  const index = consistentValue(
    sources,
    ["idInGroup", "id_in_group"],
    (value) => providerNumber(value, 0),
  )
  const itemCount = consistentValue(
    sources,
    ["totalItemInGroup", "total_item_in_group"],
    (value) => providerNumber(value, 2, 100),
  )
  const parsed = zaloAccountAlbumSchema.safeParse({
    layoutId,
    index,
    itemCount,
  })
  return parsed.success ? parsed.data : undefined
}
