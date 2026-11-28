// @vitest-environment node

import { describe, expect, test } from "vitest"
import { buildConversationWhere } from "@/features/conversations/queries/build-conversation-where"
import { listConversationsRequest } from "@/features/conversations/schema/query"

describe("buildConversationWhere — keyset cursor", () => {
  test("tie-breaker compares lastActivityAt with an explicit eq operator", () => {
    // Drizzle's relational filter treats a bare Date as an (empty) operator
    // object and drops it, which collapsed the tie-breaker to `id < cursor.id`
    // and made later pages repeat newer conversations — the inbox stopped
    // loading once a whole page came back as duplicates.
    const lastActivityAt = new Date("2026-11-08T04:19:40.433Z")
    const where = buildConversationWhere(
      "ws-1",
      {},
      { lastActivityAt, id: "100" },
    )

    expect(where.OR).toEqual([
      { lastActivityAt: { lt: lastActivityAt } },
      { lastActivityAt: { isNull: true } },
      { lastActivityAt: { eq: lastActivityAt }, id: { lt: "100" } },
    ])
  })

  test("null-activity cursor only pages through null-activity rows", () => {
    const where = buildConversationWhere(
      "ws-1",
      {},
      { lastActivityAt: null, id: "100" },
    )

    expect(where.OR).toEqual([
      { lastActivityAt: { isNull: true }, id: { lt: "100" } },
    ])
  })

  test.each([
    "person",
    "channelGroup",
  ] as const)("matches Zalo Account %s on the same inbox as the selected channel and inbox IDs", (zaloConversationKind) => {
    const input = listConversationsRequest.parse({
      workspaceId: "1",
      channel: "zaloAccount",
      inboxIds: ["22"],
      tags: ["unread"],
      zaloConversationKind,
    })
    const where = buildConversationWhere("1", input, {
      lastActivityAt: null,
      id: "100",
    })

    expect(where.contactInboxes).toEqual({
      channel: "zaloAccount",
      inboxId: { in: ["22"] },
      contactKind: zaloConversationKind,
    })
    expect(where.OR).toEqual([
      { lastActivityAt: { isNull: true }, id: { lt: "100" } },
    ])
    expect(where.AND).toHaveLength(1)
  })

  test.each([
    "omnichannel",
    "messenger",
    "zalo",
  ] as const)("ignores a stale Zalo Account conversation kind on %s", (channel) => {
    const where = buildConversationWhere(
      "1",
      { channel, inboxIds: ["22"], zaloConversationKind: "channelGroup" },
      null,
    )

    expect(where.contactInboxes).toEqual({
      ...(channel === "omnichannel" ? {} : { channel }),
      inboxId: { in: ["22"] },
    })
  })
})
