// The model has already finished its final step. A wait-only reply has no
// worker behind it and would leave the customer waiting for a second message.
const waitingVi =
  /^(?:dạ[,! ]*|vâng[,! ]*)?(?:em|mình|tôi) (?:đang|sẽ) (?:kiểm tra|tra cứu)[^.!?\n]{0,140}[.!?]?\s*(?:(?:anh|chị|bạn) (?:chờ|đợi) (?:em )?)?(?:một (?:chút(?: xíu)?|xíu|lát)|chút xíu)(?: nhé| nha| ạ| nhé ạ)*[.!…]*$/iu
const waitingEn =
  /^(?:(?:sure|ok(?:ay)?)[,! ]*)?(?:let me check|i['’]ll check|i(?:['’]m| am) checking)[^.!?\n]{0,100}[.!?]?\s*(?:please wait|(?:just |give me )?a (?:moment|second))(?: please)?[.!…]*$/iu

export async function* renderInboxFinalReply(finalStep: AsyncIterable<string>) {
  for await (const text of finalStep) {
    const reply = text.trim()
    if (waitingVi.test(reply)) {
      yield "Em chưa lấy được kết quả cho yêu cầu này trong cuộc trò chuyện."
    } else if (waitingEn.test(reply)) {
      yield "I couldn't get a result for that request in this conversation."
    } else {
      yield text
    }
  }
}
