import { describe, expect, it } from "vitest"
import { type GroupEvent, GroupEventType } from "zca-js"
import { normalizeProviderGroupEvent } from "../src/runtime/provider-group-event"

const timestamp = 1_700_000_000_000

const makeEvent = (
  type: GroupEventType.NEW_PIN_TOPIC | GroupEventType.UNPIN_TOPIC,
  topicType: number,
): GroupEvent =>
  ({
    type,
    threadId: "501",
    isSelf: false,
    act: type,
    data: {
      actorId: "502",
      groupId: "501",
      oldBoardVersion: 1,
      boardVersion: 2,
      topic: {
        id: "503",
        type: topicType,
        editTime: timestamp,
        params: { global_msg_id: "504" },
      },
    },
  }) as GroupEvent

describe("Zalo message pin events", () => {
  it.each([
    [GroupEventType.NEW_PIN_TOPIC, "messagePinned"],
    [GroupEventType.UNPIN_TOPIC, "messageUnpinned"],
  ] as const)("normalizes %s for a message topic", (type, kind) => {
    const event = makeEvent(type, 2)
    const normalized = normalizeProviderGroupEvent(event, "505", timestamp)
    expect(normalized).toMatchObject({ kind, providerGroupId: "501" })
    expect(normalizeProviderGroupEvent(event, "505", timestamp)).toEqual(
      normalized,
    )
  })

  it("keeps pinning a note distinct from pinning a message", () => {
    expect(
      normalizeProviderGroupEvent(
        makeEvent(GroupEventType.NEW_PIN_TOPIC, 0),
        "505",
        timestamp,
      ),
    ).toMatchObject({ kind: "topicUpdated" })
  })
})
