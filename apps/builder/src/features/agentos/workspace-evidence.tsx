"use client"

import Link from "next/link"
import { useFormatter, useTranslations } from "next-intl"
import { z } from "zod"

const channelCounts = z.object({
  from: z.string(),
  to: z.string(),
  total: z.number().int().nonnegative(),
  channels: z.array(
    z.object({ channel: z.string(), count: z.number().int().nonnegative() }),
  ),
})

const contactCount = z.object({ count: z.number().int().nonnegative() })
const conversationId = z.string().regex(/^\d+$/)
const conversationResult = z.object({ conversationId })
const messageResults = z.object({
  timezone: z.string().optional(),
  messages: z.array(
    z.object({
      conversationId,
      messageId: z.string().regex(/^\d+$/).optional(),
      createdAt: z.iso.datetime({ offset: true }).optional(),
    }),
  ),
})
export function hasMessageSources(result: unknown) {
  const parsed = messageResults.safeParse(result)
  return parsed.success && parsed.data.messages.length > 0
}

const waitingResult = z.object({
  conversations: z.array(
    z.object({ id: conversationId, name: z.string().nullish() }),
  ),
})

export function JavisEvidence({
  result,
  tool,
  workspaceId,
}: {
  result: unknown
  tool: string
  workspaceId: string
}) {
  const t = useTranslations()
  const format = useFormatter()
  const inbox = `/space/${workspaceId}/inbox`

  if (tool === "count_inbound_contacts") {
    const stats = channelCounts.safeParse(result)
    if (stats.success) {
      return (
        <div className="mt-2 rounded-md border px-3 py-2">
          <p className="font-medium">
            {t("agentos.workspace.totalContacts", {
              count: stats.data.total,
            })}
          </p>
          <p className="text-muted-foreground text-xs">
            {stats.data.from} → {stats.data.to}
          </p>
          <table className="mt-2 w-full table-auto text-sm">
            <thead>
              <tr className="border-b text-muted-foreground">
                <th className="py-1 text-start font-medium" scope="col">
                  {t("fields.channel.label")}
                </th>
                <th className="py-1 text-end font-medium" scope="col">
                  {t("agentos.workspace.contacts")}
                </th>
              </tr>
            </thead>
            <tbody>
              {stats.data.channels.map((row) => (
                <tr className="border-b last:border-0" key={row.channel}>
                  <td className="py-1">{row.channel}</td>
                  <td className="py-1 text-end tabular-nums">
                    {format.number(row.count)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
  }

  if (tool === "count_contacts") {
    const stats = contactCount.safeParse(result)
    if (stats.success) {
      return (
        <p className="mt-1">
          {t("agentos.workspace.totalContacts", { count: stats.data.count })}
        </p>
      )
    }
  }

  if (tool === "list_waiting_conversations") {
    const waiting = waitingResult.safeParse(result)
    if (waiting.success) {
      return (
        <ul className="mt-1 max-h-48 overflow-auto">
          {waiting.data.conversations.map((entry) => (
            <li key={entry.id}>
              <Link
                className="text-primary underline"
                href={`${inbox}?conversationId=${entry.id}`}
              >
                {entry.name || entry.id}
              </Link>
            </li>
          ))}
        </ul>
      )
    }
  }

  const sources = messageResults.safeParse(result)
  if (sources.success && sources.data.messages.length) {
    return (
      <ul className="mt-1 max-h-48 overflow-auto">
        {sources.data.messages.map((source) => (
          <li key={source.messageId ?? source.conversationId}>
            <Link
              className="text-primary underline"
              href={`${inbox}?conversationId=${source.conversationId}`}
            >
              {t("agentos.workspace.openSource")} · {source.conversationId}
            </Link>
            {source.messageId && (
              <span className="ms-2 font-mono text-xs">
                #{source.messageId}
              </span>
            )}
            {source.createdAt && (
              <time className="ms-2" dateTime={source.createdAt}>
                {sources.data.timezone
                  ? format.dateTime(new Date(source.createdAt), {
                      timeZone: sources.data.timezone,
                      dateStyle: "short",
                      timeStyle: "medium",
                    })
                  : source.createdAt}
              </time>
            )}
          </li>
        ))}
      </ul>
    )
  }

  if (tool === "list_contact_messages") {
    const source = conversationResult.safeParse(result)
    if (source.success) {
      return (
        <Link
          className="mt-1 block text-primary underline"
          href={`${inbox}?conversationId=${source.data.conversationId}`}
        >
          {t("agentos.workspace.openSource")}
        </Link>
      )
    }
  }

  return (
    <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">
      {JSON.stringify(result, null, 2)}
    </pre>
  )
}
