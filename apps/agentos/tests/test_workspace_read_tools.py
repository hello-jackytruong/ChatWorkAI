from chatwork_mcp import classify_tool_error
from workspace_tools import project_read_result, to_mcp_args


def test_recent_conversations_keep_sender_and_time_without_unrelated_contact_fields():
    assert to_mcp_args("list_recent_conversations", {"limit": 50}) == {
        "view": "compact",
        "perPage": 20,
    }
    assert project_read_result(
        "list_recent_conversations",
        {
            "nextCursor": "next",
            "data": [
                {
                    "id": "1",
                    "contact": {"fullName": "An", "email": "an@example.test"},
                    "messages": [
                        {
                            "id": "2",
                            "createdAt": "2026-11-29T10:30:00Z",
                            "senderType": "contact",
                            "messageType": "incoming",
                            "text": "private message",
                        }
                    ],
                }
            ],
        },
    ) == {
        "truncated": True,
        "conversations": [
            {
                "id": "1",
                "contactName": "An",
                "lastMessage": {
                    "id": "2",
                    "createdAt": "2026-11-29T10:30:00Z",
                    "senderType": "contact",
                    "messageType": "incoming",
                },
            }
        ],
    }


def test_mcp_error_diagnostics_keep_status_without_upstream_message():
    assert classify_tool_error("Error 403:\nprivate error body") == {
        "code": "builder_http_error",
        "http_status": 403,
    }
    assert classify_tool_error("Request failed: sensitive host details") == {
        "code": "builder_connection_failed",
    }
