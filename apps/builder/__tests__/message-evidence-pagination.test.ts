import { describe, expect, it, vi } from "vitest"

const list = vi.hoisted(() => vi.fn())
vi.mock("@chatbotx.io/business", () => ({
  messageService: { listEvidence: list },
}))

import { readMessageEvidence } from "@/features/messages/queries/message-evidence"

describe("message evidence pagination", () => {
  it("round trips exact timestamps and rejects cursors reused with another conversation or time interval", async () => {
    const options = {
      workspaceId: "12",
      conversationId: "22",
      limit: 1,
      from: "2026-11-29T00:00:00Z",
    }
    const boundary = { id: "88", createdAt: "2026-11-29T08:00:00.000521Z" }
    list.mockResolvedValueOnce({
      messages: [{ messageId: "88" }],
      next: boundary,
    })
    const page = await readMessageEvidence(options)
    expect(page.nextCursor).toBeTruthy()
    const cursor = page.nextCursor as string
    await expect(
      readMessageEvidence({ ...options, cursor, conversationId: "23" }),
    ).rejects.toMatchObject({ field: "cursor" })
    await expect(
      readMessageEvidence({ ...options, cursor, from: "2026-11-28T00:00:00Z" }),
    ).rejects.toMatchObject({ field: "cursor" })
    list.mockResolvedValueOnce({ messages: [], next: null })
    await readMessageEvidence({ ...options, cursor })
    expect(list.mock.lastCall?.[0].before).toEqual(boundary)
  })
})
