import { expect, it, vi } from "vitest"

const data = vi.hoisted(() => ({
  list: vi.fn(),
  inboxes: vi.fn(),
  project: vi.fn(),
}))
vi.mock("@chatbotx.io/database/repositories", () => ({
  createMessageRepository: async () => ({ listEvidence: data.list }),
}))
vi.mock("../src/contact-inbox/service", () => ({
  contactInboxService: { findManyByIds: data.inboxes },
}))
vi.mock("../src/zalo-account/message-recall.service", () => ({
  zaloAccountMessageRecallService: { projectMessagesForRead: data.project },
}))

import { listMessageEvidence } from "../src/message/message-evidence"

it("uses recall-projected quotes and bounded source excerpts, including media-only messages", async () => {
  const base = {
    conversationId: "14",
    contactInboxId: "16",
    senderType: "contact",
    messageType: "incoming",
    createdAtExact: "2026-11-29T08:00:00.000001Z",
    attachments: [],
  }
  data.list.mockResolvedValue([
    { ...base, id: "33", text: "unprojected private" },
    { ...base, id: "22" },
    { ...base, id: "11" },
    { ...base, id: "10" },
  ])
  data.project.mockResolvedValue([
    {
      ...base,
      id: "33",
      text: "visible",
      contentAttributes: {
        zaloAccount: {
          senderName: "Mai",
          retainedQuote: { lifecycle: { recalled: true } },
        },
      },
    },
    {
      ...base,
      id: "22",
      text: "retained secret",
      attachments: [{ fileType: "image" }],
      contentAttributes: { zaloAccount: { lifecycle: { recalled: true } } },
    },
    {
      ...base,
      id: "11",
      text: null,
      attachments: [{ fileType: "image", url: "secret URL" }],
    },
  ])
  data.inboxes.mockResolvedValue([
    {
      id: "16",
      contactId: "42",
      inboxId: "50",
      channel: "zaloAccount",
      contact: { fullName: "Mai" },
    },
  ])
  const result = await listMessageEvidence({ workspaceId: "19", limit: 3 })
  expect(result.messages[0]).toMatchObject({
    text: "visible",
    quote: { recalled: true, text: null },
    senderName: "Mai",
    contactId: "42",
    messageId: "33",
  })
  expect(result.messages[1]).toMatchObject({
    text: null,
    attachmentTypes: [],
    recalled: true,
  })
  expect(result.messages[2]).toMatchObject({
    text: null,
    attachmentTypes: ["image"],
  })
  expect(JSON.stringify(result)).not.toContain("secret")
  expect(result.next).toEqual({ id: "11", createdAt: base.createdAtExact })
})
