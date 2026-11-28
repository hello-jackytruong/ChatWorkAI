"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@chatbotx.io/ui/components/ui/dialog"
import { cn } from "@chatbotx.io/ui/lib/utils"
import {
  ChevronLeft,
  ChevronRight,
  ImageIcon,
  LoaderCircle,
  X,
} from "lucide-react"
import Image from "next/image"
import { useTranslations } from "next-intl"
import { type ReactNode, useRef, useState } from "react"
import type { AttachmentResource } from "@/features/attachments/schema/resource"
import { useAttachmentSource } from "@/features/attachments/utils"
import { zaloMessageLabel } from "../lib/zalo-message-label"
import {
  getZaloAccountAttributes,
  getZaloMediaUrl,
} from "../lib/zalo-rich-message"
import type { MessageResourceWithRelations } from "../schema/resource"

type Message = MessageResourceWithRelations
type Slot = {
  key: string
  message: Message
  attachment?: AttachmentResource
}

const PREVIEW_LIMIT = 9

export function ZaloImageGallery({
  items,
  caption,
  timestamp,
  highlightedId,
  renderActions,
  renderEvidence,
  onViewSaved,
}: {
  items: Message[]
  caption?: ReactNode
  timestamp?: ReactNode
  highlightedId?: string
  renderActions?: (message: Message) => ReactNode
  renderEvidence?: (message: Message) => ReactNode
  onViewSaved?: (message: Message) => void
}) {
  const t = useTranslations()
  const [selected, setSelected] = useState<{
    messageId: string
    attachmentId?: string
  }>()
  const select = (slot?: Slot) => {
    setSelected(
      slot && {
        messageId: slot.message.id,
        attachmentId: slot.attachment?.id,
      },
    )
  }
  const trigger = useRef<HTMLElement>(null)
  const swipe = useRef<number | null>(null)
  const slots: Slot[] = items.flatMap((message) => {
    const attachments = isRedacted(message)
      ? []
      : (message.attachments?.filter(({ fileType }) => fileType === "image") ??
        [])
    if (!attachments.length) {
      return [{ key: message.id, message }]
    }
    return attachments.map((attachment) => ({
      // Provider albums have one image per Message. Keep that cell mounted
      // when the attachment itself is redacted.
      key:
        attachments.length === 1
          ? message.id
          : `${message.id}:${attachment.id}`,
      message,
      attachment,
    }))
  })
  const selectedIndex = slots.findIndex(
    ({ message, attachment }) =>
      message.id === selected?.messageId &&
      attachment?.id === selected?.attachmentId,
  )
  const active = slots[selectedIndex]
  if (selected && !active) {
    setSelected(undefined)
  }
  const previous = selectedIndex > 0 ? slots[selectedIndex - 1] : undefined
  const next = selectedIndex >= 0 ? slots[selectedIndex + 1] : undefined

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          setSelected(undefined)
        }
      }}
      open={Boolean(active)}
    >
      <div
        className="@container w-80 max-w-full overflow-hidden rounded-xl bg-secondary"
        data-slot="zalo-photo-bubble"
      >
        <div
          className={cn(
            "grid gap-1",
            slots.length > 1 && "grid-cols-2",
            slots.length >= 3 &&
              slots.length !== 4 &&
              "@min-[16rem]:grid-cols-3",
          )}
        >
          {slots.slice(0, PREVIEW_LIMIT).map((slot, index) => {
            const { message } = slot
            const showActions = slots[index - 1]?.message.id !== message.id
            return (
              <div className="group/tile relative min-w-0" key={slot.key}>
                <div
                  className={cn(
                    "relative min-w-0",
                    message.id === highlightedId &&
                      "after:pointer-events-none after:absolute after:inset-0 after:ring-2 after:ring-primary after:ring-inset",
                  )}
                  data-message-id={message.id}
                >
                  {isRedacted(message) && onViewSaved ? (
                    <button
                      className="grid aspect-square w-full place-content-center bg-muted p-1 text-center text-muted-foreground text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      onClick={() => onViewSaved(message)}
                      type="button"
                    >
                      <Unavailable slot={slot} />
                      <span className="sr-only">
                        {t("zaloAccount.viewSavedContent")}
                      </span>
                    </button>
                  ) : (
                    <Preview
                      onSelect={(button) => {
                        trigger.current = button
                        select(slot)
                      }}
                      single={slots.length === 1}
                      slot={slot}
                    />
                  )}
                </div>
                {showActions && renderActions && (
                  <div className="absolute inset-e-1 top-1 flex max-w-[calc(100%-0.5rem)] flex-wrap items-center justify-end rounded-md bg-background/90 opacity-0 shadow-sm transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 [@media(hover:none)]:opacity-100">
                    {renderActions(message)}
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {slots.length > PREVIEW_LIMIT && (
          <Button
            aria-label={t("actions.expand")}
            className="mx-2.5 mt-2 mb-1"
            onClick={(event) => {
              trigger.current = event.currentTarget
              select(slots[PREVIEW_LIMIT])
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            +{slots.length - PREVIEW_LIMIT}
          </Button>
        )}
        {(caption || timestamp) && (
          <div
            className="flex flex-col gap-1 px-2.5 py-2 text-sm"
            data-slot="zalo-photo-caption"
          >
            {caption}
            {timestamp && <div className="self-end">{timestamp}</div>}
          </div>
        )}
      </div>
      {renderEvidence && (
        <div className="flex max-w-full flex-wrap gap-1">
          {slots
            .slice(0, PREVIEW_LIMIT)
            .map(({ key, message }, index) =>
              slots[index - 1]?.message.id === message.id ? null : (
                <div key={key}>{renderEvidence(message)}</div>
              ),
            )}
        </div>
      )}
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl"
        finalFocus={trigger}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
            return
          }
          const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
          const goNext = (event.key === "ArrowRight") !== rtl
          const target = goNext ? next : previous
          if (target) {
            event.preventDefault()
            select(target)
          }
        }}
        showCloseButton={false}
      >
        <DialogTitle className="pe-10">{t("fields.image.label")}</DialogTitle>
        <DialogClose
          render={
            <Button
              aria-label={t("zaloAccount.gallery.close")}
              className="absolute inset-e-2 top-2"
              size="icon"
              variant="ghost"
            >
              <X aria-hidden />
            </Button>
          }
        />
        {active && (
          <>
            <div
              className="touch-pan-y"
              onTouchEnd={(event) => {
                const start = swipe.current
                const end = event.changedTouches[0]?.clientX
                swipe.current = null
                if (
                  start != null &&
                  end != null &&
                  Math.abs(end - start) > 45
                ) {
                  const rtl =
                    getComputedStyle(event.currentTarget).direction === "rtl"
                  const goNext = end < start !== rtl
                  const target = goNext ? next : previous
                  if (target) {
                    select(target)
                  }
                }
              }}
              onTouchStart={(event) => {
                swipe.current = event.touches[0]?.clientX ?? null
              }}
            >
              {active.attachment ? (
                <Original attachment={active.attachment} key={active.key} />
              ) : (
                <p
                  className="rounded-md bg-muted p-6 text-center"
                  role="status"
                >
                  <Unavailable slot={active} />
                </p>
              )}
            </div>
            {active.attachment && active.message.text?.trim() && (
              <p className="wrap-break-word whitespace-pre-wrap">
                {active.message.text}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                aria-label={t("miniApps.view.previousImage")}
                disabled={!previous}
                onClick={() => select(previous)}
                size="icon"
                variant="outline"
              >
                <ChevronLeft aria-hidden className="rtl:rotate-180" />
              </Button>
              {selectedIndex >= 0 && (
                <span
                  aria-live="polite"
                  className="min-w-14 text-center tabular-nums"
                >
                  {selectedIndex + 1} / {slots.length}
                </span>
              )}
              <Button
                aria-label={t("miniApps.view.nextImage")}
                disabled={!next}
                onClick={() => select(next)}
                size="icon"
                variant="outline"
              >
                <ChevronRight aria-hidden className="rtl:rotate-180" />
              </Button>
              {isRedacted(active.message) && onViewSaved && (
                <Button
                  onClick={() => {
                    setSelected(undefined)
                    onViewSaved(active.message)
                  }}
                  variant="outline"
                >
                  {t("zaloAccount.viewSavedContent")}
                </Button>
              )}
            </div>
            {(renderActions || renderEvidence) && (
              <div
                className="group flex min-w-0 flex-wrap items-center justify-center gap-1"
                key={active.message.id}
              >
                {renderActions?.(active.message)}
                {renderEvidence?.(active.message)}
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function isRedacted(message: Message) {
  return Boolean(message.deletedAt || zaloMessageLabel(message))
}

function Unavailable({ slot }: { slot: Slot }) {
  const t = useTranslations()
  const label = zaloMessageLabel(slot.message)
  if (label) {
    return t(
      label === "recalled"
        ? "zaloAccount.recalled"
        : "zaloAccount.hiddenLocally",
    )
  }
  return t(
    slot.message.deletedAt
      ? "messages.messageDeleted"
      : "messages.failedToPreviewImage",
  )
}

function Preview({
  slot,
  single,
  onSelect,
}: {
  slot: Slot
  single: boolean
  onSelect: (button: HTMLButtonElement) => void
}) {
  const t = useTranslations()
  const { attachment, message } = slot
  const [failedPreview, setFailedPreview] = useState<string>()
  if (!attachment) {
    return (
      <div className="grid aspect-square place-content-center bg-muted p-1 text-center text-muted-foreground text-xs">
        <Unavailable slot={slot} />
      </div>
    )
  }
  const attributes = getZaloAccountAttributes(message.contentAttributes) as
    | {
        mediaResources?: {
          attachmentId?: string
          role?: string
          state?: string
        }[]
      }
    | undefined
  const resources = Array.isArray(attributes?.mediaResources)
    ? attributes.mediaResources.filter(
        ({ attachmentId }) => attachmentId === attachment.id,
      )
    : []
  const processing = resources.some(
    ({ role, state }) =>
      role === "original" && (state === "pending" || state === "downloading"),
  )
  const preview = resources.some(
    ({ role, state }) => role === "thumbnail" && state === "stored",
  )
    ? getZaloMediaUrl(attachment.thumbnailPath)
    : undefined
  const ratio =
    single && attachment.width && attachment.height
      ? attachment.width / attachment.height
      : 1
  const showPreview = preview && preview !== failedPreview
  return (
    <button
      aria-label={attachment.name || t("fields.image.label")}
      className="grid max-h-80 w-full cursor-zoom-in place-content-center overflow-hidden bg-muted text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      data-attachment-id={attachment.id}
      onClick={(event) => onSelect(event.currentTarget)}
      style={{ aspectRatio: ratio }}
      type="button"
    >
      {showPreview && (
        <Image
          alt=""
          className={cn(
            "absolute inset-0 size-full",
            single ? "object-contain" : "object-cover",
          )}
          height={160}
          loading="lazy"
          onError={() => setFailedPreview(preview)}
          src={preview}
          unoptimized
          width={160}
        />
      )}
      {!showPreview && processing && (
        <>
          <LoaderCircle aria-hidden className="size-5 animate-spin" />
          <span className="sr-only">{t("messages.processingImage")}</span>
        </>
      )}
      {!(showPreview || processing) && (
        <ImageIcon aria-hidden className="size-5" />
      )}
    </button>
  )
}

function Original({ attachment }: { attachment: AttachmentResource }) {
  const t = useTranslations()
  const { url, onError } = useAttachmentSource(attachment)
  const [failedOriginal, setFailedOriginal] = useState<string>()
  if (!url || url === failedOriginal) {
    return <p role="status">{t("messages.failedToPreviewImage")}</p>
  }
  return (
    <div className="flex min-w-0 flex-col items-center gap-2">
      <Image
        alt={attachment.name || t("fields.image.label")}
        className="max-h-[58dvh] w-auto max-w-full object-contain"
        height={attachment.height ?? 600}
        onError={() => {
          setFailedOriginal(url)
          onError()
        }}
        src={url}
        unoptimized
        width={attachment.width ?? 800}
      />
      <Button
        nativeButton={false}
        render={
          <a
            download={attachment.name ?? true}
            href={url}
            rel="noopener noreferrer"
            target="_blank"
          >
            {t("actions.download")}
          </a>
        }
        variant="outline"
      />
    </div>
  )
}
