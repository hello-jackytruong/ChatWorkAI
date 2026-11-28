import { Button } from "@chatbotx.io/ui/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@chatbotx.io/ui/components/ui/popover"
import { Skeleton } from "@chatbotx.io/ui/components/ui/skeleton"
import { SmileIcon } from "lucide-react"
import dynamic from "next/dynamic"
import { useTranslations } from "next-intl"
import { useState } from "react"
import { zaloEmojiAliases } from "../lib/zalo-emoji"
import { ZaloEmojiArtwork } from "./zalo-emoji-text"
import "./emoji.picker.css"

const BaseEmojiPicker = dynamic(() => import("emoji-picker-react"), {
  ssr: false,
  loading: () => <Skeleton className="size-75 rounded-xl bg-default-300" />,
})

const EmojiPicker = (props: {
  label?: string
  size?: number
  disabled?: boolean
  zaloAccount?: boolean
  onSelectEmoji: (v: string) => void
}) => {
  const {
    label,
    size = 300,
    disabled = false,
    onSelectEmoji,
    zaloAccount,
  } = props
  const t = useTranslations()
  const [showZalo, setShowZalo] = useState(Boolean(zaloAccount))

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            aria-label={label ?? t("actions.emoji")}
            className="px-2 py-1.5 [&_svg]:size-5"
            disabled={disabled}
            size="sm"
            type="button"
            variant="ghost"
          >
            <div className="flex w-5.5 justify-center">
              <SmileIcon />
            </div>
            {label}
          </Button>
        }
      />
      <PopoverContent className="w-auto border-0 p-0">
        {zaloAccount && (
          <div className="flex items-center gap-1 border-b p-1.5">
            <Button
              aria-pressed={showZalo}
              onClick={() => setShowZalo(true)}
              size="sm"
              type="button"
              variant={showZalo ? "secondary" : "ghost"}
            >
              {t("fields.zaloAccount.label")}
            </Button>
            <Button
              aria-pressed={!showZalo}
              onClick={() => setShowZalo(false)}
              size="sm"
              type="button"
              variant={showZalo ? "ghost" : "secondary"}
            >
              {t("actions.emoji")}
            </Button>
          </div>
        )}
        {zaloAccount && showZalo ? (
          <div className="grid max-h-56 w-[min(calc(100vw-2rem),19rem)] grid-cols-8 gap-1 overflow-auto p-2">
            {zaloEmojiAliases.map((alias) => (
              <Button
                aria-label={alias}
                className="size-8"
                key={alias}
                onClick={() => onSelectEmoji(alias)}
                size="icon"
                title={alias}
                type="button"
                variant="ghost"
              >
                <ZaloEmojiArtwork alias={alias} />
              </Button>
            ))}
          </div>
        ) : (
          <BaseEmojiPicker
            autoFocusSearch
            emojiVersion="0.6"
            height={size + 50}
            lazyLoadEmojis
            onEmojiClick={(v) => onSelectEmoji(v.emoji)}
            searchDisabled
            width={size}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

export default EmojiPicker
