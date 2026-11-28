"use client"

import { zaloAccountSendContentSchema } from "@chatbotx.io/sdk"
import { Button } from "@chatbotx.io/ui/components/ui/button"
import { Label } from "@chatbotx.io/ui/components/ui/label"
import { Plugin } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"
import {
  EditorContent,
  Extension,
  Mark,
  useEditor,
  useEditorState,
} from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import {
  BoldIcon,
  ItalicIcon,
  ListIcon,
  ListOrderedIcon,
  Redo2Icon,
  StrikethroughIcon,
  UnderlineIcon,
  Undo2Icon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { useRef, useState } from "react"
import {
  findZaloEmoji,
  insertZaloEmojiAlias,
  zaloEmojiPosition,
} from "../lib/zalo-emoji"
import {
  trimZaloMentionRanges,
  updateZaloMentionRanges,
  type ZaloMentionRange,
} from "../lib/zalo-mention-draft"
import {
  makeZaloRichTextDocument,
  readZaloRichTextDocument,
  trimZaloRichTextStyles,
  zaloRichTextColors,
  zaloRichTextSizes,
} from "../lib/zalo-rich-text-draft"
import type { ZaloComposerContent } from "../schema/mutation"
import EmojiPicker from "./emoji-picker"

const marks = [
  { name: "bold", label: "dynamicImages.editor.bold", Icon: BoldIcon },
  { name: "italic", label: "dynamicImages.editor.italic", Icon: ItalicIcon },
  {
    name: "underline",
    label: "zaloAccount.composer.underline",
    Icon: UnderlineIcon,
  },
  {
    name: "strike",
    label: "miniApps.properties.strikethrough",
    Icon: StrikethroughIcon,
  },
] as const

const listOptions = [
  { name: "bulletList", Icon: ListIcon, label: "•" },
  { name: "orderedList", Icon: ListOrderedIcon, label: "1." },
] as const

function styleMark(
  name: string,
  allowed: readonly string[],
  toStyle: (value: string) => string,
) {
  return Mark.create({
    name,
    addAttributes() {
      return {
        style: {
          default: null,
          parseHTML: (element: HTMLElement) =>
            element.getAttribute(`data-${name}`),
        },
      }
    },
    parseHTML() {
      return [{ tag: `span[data-${name}]` }]
    },
    renderHTML({ HTMLAttributes }) {
      const value = allowed.find((style) => style === HTMLAttributes.style)
      return value
        ? ["span", { [`data-${name}`]: value, style: toStyle(value) }, 0]
        : ["span", 0]
    },
  })
}

const extensions = [
  StarterKit.configure({
    blockquote: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    link: false,
  }),
  styleMark(
    "zaloColor",
    zaloRichTextColors,
    (style) => `color: #${style.slice(2)}`,
  ),
  styleMark(
    "zaloSize",
    zaloRichTextSizes,
    (style) => `font-size: ${style.slice(2)}px`,
  ),
  Extension.create({
    name: "zaloEmojiArtwork",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          props: {
            decorations: ({ doc }) => {
              const artwork: Decoration[] = []
              doc.descendants((node, position) => {
                if (!node.isTextblock) {
                  return true
                }
                const text = node.textBetween(0, node.content.size, "\n", "\n")
                for (const { alias, index, raw } of findZaloEmoji(text)) {
                  const start = position + index + 1
                  artwork.push(
                    Decoration.inline(start, start + raw.length, {
                      class: "zalo-chat-emoji",
                      style: `--zalo-emoji-position:${zaloEmojiPosition(alias)}`,
                    }),
                  )
                }
                return false
              })
              return DecorationSet.create(doc, artwork)
            },
          },
        }),
      ]
    },
  }),
]

export type ZaloComposerDraft = {
  text: string
  mentions: ZaloMentionRange[]
  selection?: { start: number; end: number }
}

export function ZaloRichTextComposer({
  draft,
  onCancel,
  onSend,
}: {
  draft: ZaloComposerDraft
  onCancel: (draft: ZaloComposerDraft) => void
  onSend: (content: ZaloComposerContent, consumedDraft: string) => boolean
}) {
  const t = useTranslations()
  const draftRef = useRef(draft)
  const [urgency, setUrgency] = useState<0 | 1 | 2>(0)
  const [invalid, setInvalid] = useState(false)
  const editor = useEditor({
    extensions,
    content: makeZaloRichTextDocument(draft.text),
    immediatelyRender: false,
    editorProps: {
      attributes: {
        "aria-label": t("actions.typeMessage"),
        "aria-multiline": "true",
        class:
          "min-h-24 max-h-48 overflow-y-auto rounded-md border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring whitespace-pre-wrap wrap-break-word [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:ps-5 [&_ul]:ps-5",
        role: "textbox",
      },
    },
    onCreate: ({ editor: current }) => {
      const position = (offset: number) =>
        offset + draft.text.slice(0, offset).split("\n").length
      if (draft.selection) {
        current.commands.setTextSelection({
          from: position(draft.selection.start),
          to: position(draft.selection.end),
        })
      }
      current.view.focus()
    },
    onUpdate: ({ editor: current }) => {
      const { text } = readZaloRichTextDocument(current.getJSON())
      const previous = draftRef.current
      draftRef.current = {
        text,
        mentions: updateZaloMentionRanges(
          previous.text,
          text,
          previous.mentions,
        ),
      }
      setInvalid(false)
    },
  })
  const formatting = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      hasSelection: current?.state.selection.empty === false,
      activeMarks: marks
        .filter(({ name }) => current?.isActive(name))
        .map(({ name }) => name),
      activeLists: listOptions
        .filter(({ name }) => current?.isActive(name))
        .map(({ name }) => name),
      activeColor: current?.getAttributes("zaloColor").style,
      activeSize: current?.getAttributes("zaloSize").style,
      canUndo: current?.can().undo(),
      canRedo: current?.can().redo(),
    }),
  })

  const submit = () => {
    if (!editor) {
      return
    }
    const { text, styles } = readZaloRichTextDocument(editor.getJSON())
    const trimmed = trimZaloRichTextStyles(text, styles)
    const mentions = trimZaloMentionRanges(text, draftRef.current.mentions)
    const content = zaloAccountSendContentSchema.safeParse({
      kind: "text",
      text: text.trim(),
      urgency,
      ...(trimmed.length && { styles: trimmed }),
      ...(mentions.length && { mentions }),
    })
    if (
      !(
        content.success &&
        onSend({ zaloAccountContent: content.data }, draft.text)
      )
    ) {
      setInvalid(true)
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <fieldset
        aria-label={t("miniApps.components.RichText")}
        className="flex min-w-0 flex-wrap items-center gap-1"
      >
        <EmojiPicker
          onSelectEmoji={(alias) => {
            if (!editor) {
              return
            }
            const { $from, $to } = editor.state.selection
            const text = insertZaloEmojiAlias(
              alias,
              $from.parent.textBetween(0, $from.parentOffset),
              $to.parent.textBetween($to.parentOffset, $to.parent.content.size),
            )
            editor.chain().focus().insertContent({ type: "text", text }).run()
          }}
          zaloAccount
        />
        <Button
          aria-label={t("actions.undo")}
          disabled={!formatting?.canUndo}
          onClick={() => editor?.chain().focus().undo().run()}
          onMouseDown={(event) => event.preventDefault()}
          size="icon"
          type="button"
          variant="ghost"
        >
          <Undo2Icon aria-hidden />
        </Button>
        <Button
          aria-label={t("actions.redo")}
          disabled={!formatting?.canRedo}
          onClick={() => editor?.chain().focus().redo().run()}
          onMouseDown={(event) => event.preventDefault()}
          size="icon"
          type="button"
          variant="ghost"
        >
          <Redo2Icon aria-hidden />
        </Button>
        {marks.map(({ name, label, Icon }) => (
          <Button
            aria-label={t(label)}
            aria-pressed={formatting?.activeMarks.includes(name) ?? false}
            className="size-8"
            disabled={!formatting?.hasSelection}
            key={name}
            onClick={() => {
              editor?.commands.toggleMark(name)
              editor?.view.focus()
            }}
            onMouseDown={(event) => event.preventDefault()}
            size="icon"
            title={t(label)}
            type="button"
            variant={
              formatting?.activeMarks.includes(name) ? "secondary" : "ghost"
            }
          >
            <Icon aria-hidden />
          </Button>
        ))}
        {listOptions.map(({ name, Icon, label }) => (
          <Button
            aria-label={`${t("ecommerceSettings.general.webshopProductView.options.list")} ${label}`}
            aria-pressed={formatting?.activeLists.includes(name) ?? false}
            className="size-8"
            disabled={!editor}
            key={name}
            onClick={() => {
              editor?.commands.toggleList(name, "listItem")
              editor?.view.focus()
            }}
            onMouseDown={(event) => event.preventDefault()}
            size="icon"
            type="button"
            variant={
              formatting?.activeLists.includes(name) ? "secondary" : "ghost"
            }
          >
            <Icon aria-hidden />
          </Button>
        ))}
        {zaloRichTextColors.map((style) => {
          const color = `#${style.slice(2).toUpperCase()}`
          const label = `${t("pipelines.stage.textColor")} ${color}`
          return (
            <Button
              aria-label={label}
              aria-pressed={formatting?.activeColor === style}
              className="size-8"
              disabled={!formatting?.hasSelection}
              key={style}
              onClick={() => {
                editor?.commands.toggleMark("zaloColor", { style })
                editor?.view.focus()
              }}
              onMouseDown={(event) => event.preventDefault()}
              size="icon"
              title={label}
              type="button"
              variant={
                formatting?.activeColor === style ? "secondary" : "ghost"
              }
            >
              <span
                aria-hidden
                className="size-4 rounded-full border"
                style={{ backgroundColor: color }}
              />
            </Button>
          )
        })}
        {zaloRichTextSizes.map((style) => (
          <Button
            aria-label={`${t("dynamicImages.editor.fontSize")} ${style.slice(2)}`}
            aria-pressed={formatting?.activeSize === style}
            disabled={!formatting?.hasSelection}
            key={style}
            onClick={() => {
              editor?.commands.toggleMark("zaloSize", { style })
              editor?.view.focus()
            }}
            onMouseDown={(event) => event.preventDefault()}
            size="sm"
            type="button"
            variant={formatting?.activeSize === style ? "secondary" : "ghost"}
          >
            {style.slice(2)}
          </Button>
        ))}
      </fieldset>
      <EditorContent editor={editor} />
      {invalid && (
        <p className="text-destructive text-xs" role="alert">
          {t("validation.form.invalid")}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Label className="me-auto flex items-center gap-1.5">
          {t("pipelines.item.priority")}
          <select
            className="rounded border bg-background px-1.5 py-1 text-sm"
            onChange={(event) => {
              const value = Number(event.currentTarget.value)
              if (value === 0 || value === 1 || value === 2) {
                setUrgency(value)
              }
            }}
            value={urgency}
          >
            <option value={0}>{t("miniApps.options.fontWeight.normal")}</option>
            <option value={1}>{t("pipelines.priority.high")}</option>
            <option value={2}>{t("zaloAccount.composer.urgent")}</option>
          </select>
        </Label>
        <Button
          onClick={() => onCancel(draftRef.current)}
          size="sm"
          type="button"
          variant="ghost"
        >
          {t("actions.cancel")}
        </Button>
        <Button disabled={!editor} onClick={submit} size="sm" type="button">
          {t("actions.send")}
        </Button>
      </div>
    </div>
  )
}
