"""Keep turn references compact and customer-visible action claims evidence based."""

import re

_SEND_CLAIM_VI = re.compile(
    r"(?:em|mình|tôi|javis|trợ lý)\s+(?:vừa\s+|đã\s+)(?:gửi|nhắn)(?:\s|[.!])|(?:tin nhắn|lời nhắn)\s+(?:đã\s+được|đã)\s+gửi",
    re.I,
)
_SEND_CLAIM_EN = re.compile(
    r"\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:already\s+|just\s+)?(?:sent|messaged|texted)\b|\b(?:message|text) (?:has been|was) sent\b",
    re.I,
)
_MEMORY_CLAIM_VI = re.compile(
    r"(?:^|[.!?]\s+)(?:dạ[, ]+)?(?:(?:em|mình|tôi|javis)\s+)?"
    r"(?:vừa|đã|sẽ)\s+(?:ghi nhớ|lưu (?:lại |vào bộ nhớ|sở thích))",
    re.I,
)
_MEMORY_CLAIM_EN = re.compile(
    r"\b(?:I|we)(?:(?:'ve| have)?\s+(?:saved|stored|remembered)|(?:'ll| will) remember)"
    r"\s+(?:your preference|that|this|to call you)",
    re.I,
)
_WAIT_VI = re.compile(
    r"(?:em|tôi|mình)\s+(?:đang|sẽ)\s+(?:kiểm tra|tra cứu).*?(?:một (?:chút|lát|xíu)|chờ|đợi)",
    re.I | re.S,
)
_WAIT_EN = re.compile(
    r"(?:let me check|i(?:'m| am) checking).*(?:moment|please wait|give me a second)",
    re.I | re.S,
)


_QUOTED_TEXT = re.compile(r'(?m)^ {0,3}>[^\n]*|"[^"\n]*"|“[^”]*”|«[^»]*»|‘[^’]*’')
_SEND_REQUEST_EN = re.compile(
    r"^(?:(?:hey |hi )?javis[,! ]+)?(?:(?:can|could|would) you |please )*"
    r"(?:send|message|text|reply to|tell (?!me\b|us\b))\b|\band (?:send|message|text)\b",
    re.I,
)
_SEND_REQUEST_VI = re.compile(
    r"^(?:javis[,! ]+)?(?:(?:hãy|vui lòng|làm ơn|giúp tôi|giúp mình|bạn hãy|bạn)\s+)*"
    r"(?:gửi|nhắn|trả lời cho)\b|\brồi (?:gửi|nhắn)\b",
    re.I,
)
# Workspace members commonly ask Javis to "send me the list" in the current
# chat. A verified report is the result of that request.
_IN_CHAT_REPORT = re.compile(
    r"\bsend me (?:the |a |an )?(?:list|count|summary|report|results?)\b|"
    r"\bgửi (?:cho (?:anh|chị|tôi|mình) )?(?:danh sách|số liệu|báo cáo|kết quả|bản tóm tắt)\b",
    re.I,
)
_EXTERNAL_DESTINATION = re.compile(
    r"\b(?:zalo|telegram|whatsapp|messenger|email|sms|cho khách|tới khách|đến khách|to (?:customer|contact))\b",
    re.I,
)
_IMPERSONAL_SEND = re.compile(
    r"(?:^|[.!?]\s+)(?:dạ[, ]+)?(?:đã|vừa)\s+(?:gửi|nhắn)\b", re.I
)
_CLARIFICATION = re.compile(
    r"\b(?:choose|select|which|please (?:provide|specify)|cannot|can't|unable to|"
    r"chọn|xác nhận|cung cấp|không thể|chưa thể|không tìm thấy)\b",
    re.I,
)
_VIETNAMESE = re.compile(r"[ăâêôơưđàáảãạ-ỹ]", re.I)
_TOOL_NAME = re.compile(r"[a-z][a-z0-9_]{0,99}")
_NO_SEND_VI = "Chưa có xác nhận gửi tin từ kênh cho yêu cầu này."
_NO_SEND_EN = "There is no channel confirmation for a send in this request."


def safe_unverified_reply(content, *, request="", read_steps=()):
    # Persisted send/delivery cards are rendered separately. Quoted customer
    # messages can contain first-person statements that sound like agent actions.
    plain = _QUOTED_TEXT.sub("", content.replace("*", "")).replace("’", "'")
    send_vi = _SEND_REQUEST_VI.search(request.strip())
    send_en = _SEND_REQUEST_EN.search(request.strip())
    data_steps = [step for step in read_steps if step["tool"] != "search_tools"]
    failed = [step for step in data_steps if step["status"] != "succeeded"]
    note = ""
    if failed:
        step = failed[-1]
        tool = step["tool"] if _TOOL_NAME.fullmatch(step["tool"]) else "ChatWork"
        result = step["result"] if isinstance(step["result"], dict) else {}
        status = result.get("http_status")
        diagnostic = (
            f"{tool} (HTTP {status})"
            if type(status) is int and 400 <= status <= 599
            else tool
        )
        note = (
            f"Không xác minh được dữ liệu qua {diagnostic}."
            if _VIETNAMESE.search(request)
            else f"Could not verify data using {diagnostic}."
        )
        if len(failed) == len(data_steps):
            return note
    if _MEMORY_CLAIM_VI.search(plain):
        return "Để lưu sở thích, hãy gửi một tin riêng bắt đầu bằng /remember."
    if _MEMORY_CLAIM_EN.search(plain):
        return "To save a preference, send a separate message starting with /remember."
    if _SEND_CLAIM_VI.search(plain) or _IMPERSONAL_SEND.search(plain):
        return _NO_SEND_VI
    if _SEND_CLAIM_EN.search(plain):
        return _NO_SEND_EN
    report_in_chat = (
        any(step["status"] == "succeeded" for step in data_steps)
        and _IN_CHAT_REPORT.search(request)
        and not _EXTERNAL_DESTINATION.search(request)
    )
    if (send_vi or send_en) and not report_in_chat:
        unconfirmed = _NO_SEND_VI if send_vi else _NO_SEND_EN
        # A plain "done" (or any other terminal response) has no evidentiary
        # value. Keep actionable questions and limitations alongside the state.
        if _CLARIFICATION.search(plain):
            return f"{unconfirmed}\n\n{content}"
        return unconfirmed
    if len(plain) <= 180:
        if _WAIT_VI.search(plain):
            return "Lượt này đã kết thúc. Chưa có kết quả được xác minh."
        if _WAIT_EN.search(plain):
            return "This request has finished without a verified result."
    return f"{content}\n\n{note}" if note else content


def source_refs(result):
    if not isinstance(result, dict):
        return []
    rows = list(result.get("messages") or [])
    for entry in result.get("conversations") or []:
        if isinstance(entry, dict):
            rows.append({**entry, **(entry.get("lastMessage") or {})})
    refs = []
    for row in rows[:20]:
        if not isinstance(row, dict) or not row.get("conversationId"):
            continue
        refs.append(
            {
                key: row[key]
                for key in (
                    "contactId",
                    "conversationId",
                    "contactInboxId",
                    "inboxId",
                    "messageId",
                    "createdAt",
                )
                if isinstance(row.get(key), str) and len(row[key]) <= 64
            }
        )
    return refs
