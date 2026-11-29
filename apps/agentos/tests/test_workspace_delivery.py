from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from workspace import WorkspaceRuntime


def test_outbound_turn_uses_its_receipt_even_if_the_model_claimed_it_was_sent():
    step = SimpleNamespace(
        id="operation", tool="messages_create", status="queued", result={}
    )
    view = WorkspaceRuntime.turn_view(
        {
            "id": "turn",
            "request": "Send hello",
            "text": "I sent it",
            "native_id": "run",
            "config": {},
            "state": "answered",
        },
        [step],
    )
    assert view["text"] == ""
    assert view["steps"][0]["id"] == "operation"


@pytest.mark.parametrize(
    ("evidence", "expected"),
    [
        (
            {"status": "succeeded", "commandId": "other", "receipt": "provider"},
            "unknown",
        ),
        ({"status": "succeeded", "commandId": "51"}, "unknown"),
        ({"status": "queued", "commandId": "51", "messageId": "71"}, "queued"),
        ({"status": "failed", "commandId": "51"}, "failed"),
        (
            {"status": "succeeded", "commandId": "51", "receipt": "provider"},
            "succeeded",
        ),
        (None, "unknown"),
    ],
)
def test_reconciliation_accepts_only_the_original_command_and_channel_ack(
    evidence, expected
):
    from workspace_delivery import settle_evidence

    result = {
        "proposed": {"clientId": "51"},
        "claimedAt": (datetime.now(UTC) - timedelta(minutes=5)).isoformat(),
    }
    status, _ = settle_evidence("queued", result, evidence, datetime.now(UTC))
    assert status == expected


def test_named_recipient_search_keeps_same_name_and_channel_choices_without_private_identifiers():
    from workspace_tools import project_read_result

    result = project_read_result(
        "search_contacts",
        {
            "data": [
                {
                    "id": "11",
                    "fullName": "Lan",
                    "email": "private",
                    "conversation": {"id": "41"},
                    "contactInboxes": [
                        {
                            "id": "51",
                            "inboxId": "61",
                            "channel": "zaloAccount",
                            "sourceId": "provider-uid",
                            "inbox": {"name": "Sales"},
                        },
                        {
                            "id": "52",
                            "inboxId": "62",
                            "channel": "telegram",
                            "inbox": {"name": "Support"},
                        },
                    ],
                },
                {
                    "id": "12",
                    "fullName": "Lan",
                    "conversation": {"id": "42"},
                    "contactInboxes": [],
                },
            ]
        },
        {"limit": 2},
    )
    assert result["truncated"] and len(result["contacts"]) == 2
    assert result["contacts"][0]["conversationId"] == "41"
    assert result["contacts"][0]["inboxes"] == [
        {
            "contactInboxId": "51",
            "inboxId": "61",
            "channel": "zaloAccount",
            "name": "Sales",
        },
        {
            "contactInboxId": "52",
            "inboxId": "62",
            "channel": "telegram",
            "name": "Support",
        },
    ]
    assert "private" not in str(result) and "provider-uid" not in str(result)
