import pytest

from workspace_integrity import ReplyAssessment, answer_digest, can_display, source_refs


@pytest.mark.parametrize(
    ("kind", "supported", "indices", "visible"),
    [
        ("unsupported", False, [], False),
        ("conversation", True, [], True),
        ("clarification", True, [], True),
        ("workspace_result", True, [0], True),
        ("workspace_result", True, [], False),
        ("workspace_result", True, [-1], False),
        ("workspace_result", True, [1], False),
        ("workspace_result", True, [2], False),
        ("workspace_result", False, [0], False),
    ],
)
def test_draft_requires_consistent_semantic_verdict_and_real_evidence(
    kind, supported, indices, visible
):
    assessment = ReplyAssessment(kind=kind, supported=supported, evidence=indices)
    steps = [
        {"tool": "count_contacts", "status": "succeeded"},
        {"tool": "count_other", "status": "failed"},
        {"tool": "search_tools", "status": "succeeded"},
    ]
    assert can_display(assessment, steps) is visible


def test_review_is_bound_to_exact_generation_and_text():
    assert answer_digest("résultat", 0) != answer_digest("résultat", 1)
    assert answer_digest("résultat", 1) != answer_digest("autre", 1)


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
