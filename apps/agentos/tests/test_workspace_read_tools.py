from chatwork_mcp import classify_tool_error
from workspace_tools import project_read_result, to_mcp_args


def test_recent_conversations_keep_sender_and_time_without_unrelated_contact_fields():
    assert to_mcp_args("list_recent_conversations", {"limit": 50}) == {
        "view": "compact",
        "perPage": 20,
    }
    page = project_read_result(
        "list_recent_conversations",
        {
            "nextCursor": "next",
            "data": [
                {
                    "id": "1",
                    "contact": {"id": "31", "fullName": "An", "email": "private"},
                    "contactInboxes": [
                        {"id": "51", "inboxId": "71", "channel": "zaloAccount"}
                    ],
                    "messages": [
                        {
                            "id": "2",
                            "contactInboxId": "51",
                            "createdAt": "2026-11-29T10:30:00Z",
                            "senderType": "contact",
                            "messageType": "incoming",
                            "text": "hello",
                        }
                    ],
                }
            ],
        },
    )
    conversation = page["conversations"][0]
    assert conversation["conversationId"] == "1"
    message = conversation["lastMessage"]
    assert (message["text"], message["messageId"], message["contactId"]) == (
        "hello",
        "2",
        "31",
    )
    assert (message["channel"], message["contactInboxId"], message["inboxId"]) == (
        "zaloAccount",
        "51",
        "71",
    )
    assert page["nextCursor"] == "next"
    assert "private" not in str(page)


def test_recall_and_attachment_only_have_safe_descriptions():
    page = project_read_result(
        "list_contact_messages",
        {
            "data": [
                {
                    "id": "2",
                    "conversationId": "11",
                    "messageType": "incoming",
                    "text": "retained",
                    "attachments": [{"fileType": "video"}],
                    "contentAttributes": {
                        "zaloAccount": {"lifecycle": {"recalled": True}}
                    },
                },
                {
                    "id": "3",
                    "conversationId": "11",
                    "text": None,
                    "messageType": "incoming",
                    "attachments": [{"fileType": "image", "url": "private"}],
                },
            ]
        },
    )
    recalled, photo = page["messages"]
    assert (
        recalled["recalled"]
        and recalled["text"] is None
        and recalled["attachmentTypes"] == []
    )
    assert photo["attachmentTypes"] == ["image"]
    assert "private" not in str(page)


def test_mcp_error_diagnostics_keep_status_without_upstream_message():
    assert classify_tool_error("Error 403:\nprivate error body") == {
        "code": "builder_http_error",
        "http_status": 403,
    }
    assert classify_tool_error("Request failed: sensitive host details") == {
        "code": "builder_connection_failed",
    }


def test_public_validation_error_returns_only_the_allowed_field():
    result = classify_tool_error(
        'Error 422:\n{"code":"invalidRequestData","data":{"issues":[{"path":["from"],"message":"private input"}]}}'
    )
    assert result == {"code": "invalid_arguments", "http_status": 422, "field": "from"}
    result = classify_tool_error(
        'Error 422:\n{"code":"validation","message":"Invalid cursor for this message query."}'
    )
    assert result == {"code": "invalid_cursor", "http_status": 422, "field": "cursor"}


def test_trace_contains_source_ids_without_content_or_names():
    from workspace_tools import read_trace

    result = read_trace(
        "list_latest_inbound_messages",
        {
            "messages": [
                {
                    "messageId": "7",
                    "conversationId": "3",
                    "text": "body",
                    "quote": {"text": "quoted"},
                    "contactName": "customer",
                }
            ]
        },
    )
    assert result == {"messages": [{"messageId": "7", "conversationId": "3"}]}


def test_native_reads_keep_only_sources_or_operation_names_in_trace():
    from workspace_tools import read_trace

    page = {"messages": [{"messageId": "9", "conversationId": "4", "text": "private"}]}
    assert read_trace("messages_list_evidence", page, native=True) == {
        "messages": [{"messageId": "9", "conversationId": "4"}]
    }
    assert read_trace(
        "contacts_get", {"contact": {"email": "private"}}, native=True
    ) == {"operation": "contacts_get"}
