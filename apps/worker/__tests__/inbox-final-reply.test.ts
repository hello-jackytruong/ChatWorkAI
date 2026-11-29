import { Readable } from "node:stream"
import { expect, test } from "vitest"
import { renderInboxFinalReply } from "../src/integration/handlers/automated-response/final-reply"

test("a turn that produced only a progress promise gives an immediate terminal answer", async () => {
  const chunks = (text: string) => Readable.from([text])
  const message = await Array.fromAsync(
    renderInboxFinalReply(
      chunks(
        "Dạ, em sẽ kiểm tra xem có bao nhiêu người đang nhắn tin trong nhóm này nhé! Một chút xíu ạ.",
      ),
    ),
  )
  expect(message.join("")).toContain("chưa lấy được kết quả")
  const result = "Dạ, em đã kiểm tra. Có 3 người nhắn hôm nay."
  expect(await Array.fromAsync(renderInboxFinalReply(chunks(result)))).toEqual([
    result,
  ])
})
