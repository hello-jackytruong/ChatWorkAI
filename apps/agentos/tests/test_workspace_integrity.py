from workspace_integrity import safe_unverified_reply, source_refs


def test_uncorroborated_send_and_wait_claims_are_not_shown_as_success():
    assert (
        safe_unverified_reply("Dạ sếp, em đã nhắn cho khách rồi ạ.")
        != "Dạ sếp, em đã nhắn cho khách rồi ạ."
    )
    assert (
        safe_unverified_reply("I've sent the message to Jane.")
        != "I've sent the message to Jane."
    )
    assert (
        safe_unverified_reply("Dạ, em đang kiểm tra thông tin. Một chút nhé!")
        != "Dạ, em đang kiểm tra thông tin. Một chút nhé!"
    )
    assert (
        safe_unverified_reply("Có 3 người nhắn hôm nay.") == "Có 3 người nhắn hôm nay."
    )


def test_source_refs_only_store_identifiers_from_recent_evidence():
    msg = {
        "contactId": "21",
        "conversationId": "31",
        "messageId": "42",
        "createdAt": "2026-11-29T04:00:00Z",
        "text": "private",
    }
    assert source_refs({"messages": [msg]}) == [
        {k: v for k, v in msg.items() if k != "text"}
    ]


def test_only_stored_receipts_can_acknowledge_member_memory():
    assert "separate message" in safe_unverified_reply("I've saved your preference.")
    assert "/remember" in safe_unverified_reply("Dạ, em đã ghi nhớ sở thích này.")
    assert (
        safe_unverified_reply("Your saved preference is a short reply.")
        == "Your saved preference is a short reply."
    )


def test_inbound_quotes_can_report_a_customers_own_send():
    content = "An nhắn: “Tôi đã gửi giấy tờ rồi.”"
    assert safe_unverified_reply(content, request="Ai vừa nhắn và nói gì?") == content
    content = "An wrote:\n> I sent the signed papers this morning."
    assert (
        safe_unverified_reply(content, request="Tell me who just messaged.") == content
    )


def test_unverified_send_keeps_recipient_questions_but_not_completion_claims():
    request = "Gửi tin nhắn cho An"
    assert "Chưa có xác nhận" in safe_unverified_reply(
        "Đã gửi tin nhắn cho An.", request=request
    )
    assert "Chưa có xác nhận" in safe_unverified_reply("Xong rồi!", request=request)
    assert "no channel confirmation" in safe_unverified_reply(
        "Done!", request="Please send a message to An"
    )
    choice = "Có hai khách tên An. Bạn chọn An ở hộp thư A hay B?"
    assert choice in safe_unverified_reply(choice, request=request)
    assert "Đã gửi" not in safe_unverified_reply(
        "Đã gửi tin nhắn cho An. Bạn cần thêm gì?", request=request
    )


def test_failed_read_cannot_be_completed_by_discovery_or_invented_numbers():
    discovery = {
        "tool": "search_tools",
        "status": "succeeded",
        "result": {"matches": []},
    }
    failure = {
        "tool": "count_contacts",
        "status": "failed",
        "result": {"http_status": 403, "error": "private detail"},
    }
    answer = safe_unverified_reply(
        "There are 921 contacts.",
        request="How many contacts?",
        read_steps=[discovery, failure],
    )
    assert "921" not in answer and "private detail" not in answer
    assert "count_contacts" in answer and "HTTP 403" in answer
    partial = safe_unverified_reply(
        "The first page returned 12 contacts.",
        request="How many contacts?",
        read_steps=[
            {"tool": "list_recent_conversations", "status": "succeeded", "result": {}},
            failure,
        ],
    )
    assert "12 contacts" in partial and "HTTP 403" in partial


def test_give_me_the_list_in_workspace_chat_preserves_verified_answer():
    result = "Mai, An và Lan."
    steps = [{"tool": "search_contacts", "status": "succeeded", "result": {}}]
    for request in (
        "Gửi danh sách tên của liên hệ cho anh",
        "Gửi cho tôi danh sách liên hệ",
        "Send me the list of contacts",
    ):
        assert safe_unverified_reply(result, request=request, read_steps=steps) == result
