import asyncio
import json
import time
from uuid import uuid4

import pytest
from test_workspace import (
    expire_worker_lock_grace,
    wait_for_turn,
    wait_for_worker_interruption,
)

from workspace import WorkspaceChat
from workspace_tools import make_workspace_tools

pytest_plugins = ["test_workspace"]


def large_catalog():
    writes = ["folders_create", "folders_update"] + [
        f"future_resource_update_{i}" for i in range(300)
    ]
    return {
        "mcp_operations": writes + [f"future_resource_get_{i}" for i in range(400)],
        "mcp_write_operations": writes,
        "mcp_groups": ["api_contacts", "api_mini-apps"],
    }


def test_api_catalog_accepts_large_lists_of_operations_and_hyphenated_group_names():
    turn = WorkspaceChat(
        workspace_id="1",
        user_id="u",
        agent_id="2",
        thread_id=uuid4(),
        request_id=uuid4(),
        model_id="test",
        message="create a folder",
        **large_catalog(),
    )
    assert turn.execution_mode == "safe"
    assert "api_mini-apps" in turn.mcp_groups
    assert "folders_create" in turn.mcp_write_operations


def test_crm_exposes_recipient_lookup_and_bound_tag_plan():
    tools = make_workspace_tools(
        None,
        client=None,
        builder_url="",
        mcp_url="",
        secret="",
        scope={},
        turn_id="turn",
        mcp_groups=["crm"],
    )
    assert {"create_tag_and_assign", "add_tag_to_contact", "search_contacts"} <= {
        tool.__name__ for tool in tools
    }


class TagPlan:
    def __init__(self, *, interrupt=False):
        self.interrupt = interrupt

    def complete(self, message):
        if self.interrupt:
            self.interrupt = False
            raise asyncio.CancelledError
        if message["role"] == "user":
            context = json.loads(message["content"])
            if context.get("completed_actions"):
                return {"content": "Finished the requested changes."}
            return {
                "tool_calls": [
                    {
                        "id": "plan",
                        "type": "function",
                        "function": {
                            "name": "create_tag_and_assign",
                            "arguments": json.dumps(
                                {"contact_id": "31", "name": "Partner"}
                            ),
                        },
                    }
                ]
            }
        return {"content": "Prepared."}

    def tool_result(self, call):
        if call["name"] == "contacts_list_tags":
            assert call["arguments"] == {"identifier": "id:31"}
            return {"data": []}

    def execute(self, claim):
        if claim["tool"] == "tags_create":
            assert claim["arguments"] == {"name": "Partner"}
            return {"id": "93", "name": "Partner"}
        assert claim["tool"] == "contacts_add_tags"
        assert claim["expected_tag"] == {"id": "93", "name": "Partner"}
        assert claim["current_state"] == {"data": []}
        assert claim["arguments"] == {"identifier": "id:31", "tagIds": ["93"]}
        return claim["arguments"]


@pytest.mark.parametrize(
    "workspace,decision",
    [
        (TagPlan(interrupt=mode == "full"), mode)
        for mode in ("safe", "full", "cancel", "failed", "wrong_tag")
    ],
    indirect=["workspace"],
)
def test_bound_tag_plan_uses_one_approval_and_only_the_created_tag(workspace, decision):
    client, scope, requests, calls, engine = workspace
    identity = {
        "thread_id": str(uuid4()),
        **{k: scope[k] for k in ("user_id", "workspace_id")},
    }
    mode = "full" if decision == "full" else "safe"
    payload = identity | {
        "execution_mode": mode,
        "agent_id": scope["agent_id"],
        "model_id": "offline",
        "request_id": str(uuid4()),
        "message": "Create Partner and assign it to Mai",
    }
    with client() as c:
        initial = c.post("/workspace/chat", json=payload)
        initial.raise_for_status()
        assert initial.json()["turns"][0]["execution_mode"] == mode
        if mode == "full":
            job_id = initial.json()["turns"][0]["agentos_run_id"]
            wait_for_worker_interruption(engine, job_id)
        else:
            turn = wait_for_turn(c, identity, 1)[0]
            (step,) = turn["steps"]
            assert step["status"] == "pending"
            assert step["result"]["followUp"] == {
                "tool": "contacts_add_tags",
                "contactId": "31",
                "contactName": "Mai",
                "tagName": "Partner",
            }
            assert not any(call["name"] == "contacts_add_tags" for call in calls)
            target = identity | {"turn_id": turn["id"], "step_id": step["id"]}
            assert (
                c.post("/workspace/claim-authorized-write", json=target).status_code
                == 403
            )
            if decision == "cancel":
                c.post("/workspace/cancel-write", json=target).raise_for_status()
                assert [
                    s["status"] for s in wait_for_turn(c, identity, 1)[0]["steps"]
                ] == ["canceled"]
                return
            c.post("/workspace/claim-write", json=target).raise_for_status()
            settlement = {
                "status": "failed" if decision == "failed" else "succeeded",
                "result": {
                    "id": "93",
                    "name": "Other" if decision == "wrong_tag" else "Partner",
                },
            }
            c.post(
                "/workspace/settle-write", json=target | settlement
            ).raise_for_status()
            assert c.post("/workspace/claim-write", json=target).status_code == 409
    if mode == "full":
        expire_worker_lock_grace(engine, job_id)
    # Recovery must finish the plan in the background after restart.
    with client() as c:
        if decision in {"wrong_tag", "failed"}:
            turn = wait_for_turn(c, identity, 1)[0]
            assert len(turn["steps"]) == 1
            assert turn["status"] == (
                "failed" if decision == "wrong_tag" else "answered"
            )
            return
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if any(
                len(json.loads(msg["content"]).get("completed_actions", [])) == 2
                for msg in (body["messages"][-1] for body in requests)
                if msg["role"] == "user"
            ):
                break
            time.sleep(0.1)
        else:
            pytest.fail("background recovery did not return both action receipts")
        turn = wait_for_turn(c, identity, 1)[0]
        assert turn["status"] == "answered"
        assert [(s["tool"], s["status"]) for s in turn["steps"]] == [
            ("tags_create", "succeeded"),
            ("contacts_add_tags", "succeeded"),
        ]
        assert turn["steps"][1]["result"]["outcome"] == {
            "identifier": "id:31",
            "tagIds": ["93"],
        }
        assert turn["steps"][1]["result"]["parentStepId"] == turn["steps"][0]["id"]


class FolderOperations:
    def complete(self, message):
        if message["role"] != "user":
            return {"content": "Prepared."}
        actions = json.loads(message["content"]).get("completed_actions", [])
        if not actions:
            tool, args = "folders_create", {"folderType": "tag", "name": "Draft"}
        elif len(actions) == 1:
            tool, args = (
                "folders_update",
                {"id": actions[0]["outcome"]["id"], "name": "Published"},
            )
        else:
            return {"content": "The requested changes are recorded."}
        return {
            "tool_calls": [
                {
                    "id": tool,
                    "type": "function",
                    "function": {
                        "name": "call_tool",
                        "arguments": json.dumps({"operation": tool, "arguments": args}),
                    },
                }
            ]
        }

    def tool_result(self, call):
        return None

    def execute(self, claim):
        if claim["tool"] == "folders_create":
            assert claim["current_state_unavailable"] == "no read operation"
            return {"id": "109", "name": "Draft"}
        assert claim["tool"] == "folders_update"
        assert claim["current_state"] == {"name": "Draft"}
        assert claim["arguments"] == {"id": "109", "name": "Published"}
        return claim["arguments"]


@pytest.mark.parametrize(
    "workspace,mode",
    [(FolderOperations(), mode) for mode in ("safe", "full")],
    indirect=["workspace"],
)
def test_generic_actions_resume_with_verified_ids_and_safe_requires_each_new_approval(
    workspace, mode
):
    client, scope, _, calls, _ = workspace
    identity = {
        "thread_id": str(uuid4()),
        **{k: scope[k] for k in ("user_id", "workspace_id")},
    }
    request = identity | {
        "agent_id": scope["agent_id"],
        "model_id": "offline",
        "request_id": str(uuid4()),
        "message": "Create a tag folder and then rename the created folder.",
        "execution_mode": mode,
        **large_catalog(),
    }
    with client() as c:
        c.post("/workspace/chat", json=request).raise_for_status()
        if mode == "safe":
            for index, outcome in enumerate(
                [{"id": "109", "name": "Draft"}, {"id": "109", "name": "Published"}]
            ):
                turn = wait_for_turn(c, identity, 1)[0]
                assert len(turn["steps"]) == index + 1
                step = turn["steps"][-1]
                assert step["status"] == "pending"
                target = identity | {"turn_id": turn["id"], "step_id": step["id"]}
                assert (
                    c.post("/workspace/claim-authorized-write", json=target).status_code
                    == 403
                )
                claim = c.post("/workspace/claim-write", json=target)
                claim.raise_for_status()
                if index:
                    assert claim.json()["arguments"] == {
                        "id": "109",
                        "name": "Published",
                    }
                c.post(
                    "/workspace/settle-write",
                    json=target | {"status": "succeeded", "result": outcome},
                ).raise_for_status()
        turn = wait_for_turn(c, identity, 1)[0]
        assert [(step["tool"], step["status"]) for step in turn["steps"]] == [
            ("folders_create", "succeeded"),
            ("folders_update", "succeeded"),
        ]
        assert [call["name"] for call in calls] == ["folders_create", "folders_update"]


class LostFolderResponse(FolderOperations):
    def execute(self, claim):
        import httpx

        assert claim["tool"] == "folders_create"
        raise httpx.ReadTimeout(
            "The authority claimed this change but its response was lost."
        )


@pytest.mark.parametrize("workspace", [LostFolderResponse()], indirect=True)
def test_lost_full_execution_response_keeps_claim_and_stops_dependent_write(workspace):
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import update

    from workspace_storage import workspace_steps

    client, scope, _, calls, engine = workspace
    identity = {k: scope[k] for k in ("user_id", "workspace_id")} | {
        "thread_id": str(uuid4())
    }
    with client() as c:
        c.post(
            "/workspace/chat",
            json=identity
            | {
                "agent_id": scope["agent_id"],
                "model_id": "offline",
                "request_id": str(uuid4()),
                "message": "Create and rename the folder",
                "execution_mode": "full",
                **large_catalog(),
            },
        ).raise_for_status()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            turn = c.post("/workspace/history", json=identity).json()["turns"][0]
            if turn["steps"] and turn["steps"][0]["status"] == "executing":
                break
            time.sleep(0.05)
        (claimed,) = turn["steps"]
        assert claimed["status"] == "executing"
        stale = (datetime.now(UTC) - timedelta(minutes=3)).isoformat()
        with engine.begin() as conn:
            conn.execute(
                update(workspace_steps)
                .where(workspace_steps.c.id == claimed["id"])
                .values(
                    result=claimed["result"]
                    | {"claimedAt": stale, "dispatchAfter": stale}
                )
            )
    with client() as c:
        after = wait_for_turn(c, identity, 1)[0]
        (step,) = after["steps"]
        assert step["id"] == claimed["id"] and step["status"] == "unknown"
        assert step["result"]["dispatchAttempts"] == 1
        assert (
            c.post(
                "/workspace/claim-authorized-write",
                json=identity | {"turn_id": turn["id"], "step_id": claimed["id"]},
            ).status_code
            == 409
        )
        assert [call["name"] for call in calls] == ["folders_create"]


@pytest.mark.parametrize(
    ("proposed", "allowed"),
    [
        ({"name": "Draft", "parent": None}, True),
        ({"name": "Draft", "optional": None}, False),
        ({"name": "Draft", "mandatory": None}, False),
        ({"name": "Draft", "_confirm": None}, False),
        ({"name": "Draft", "parent": "1"}, False),
        ({"name": "Other", "parent": None}, False),
        ({"parent": None}, False),
        ({"name": "Draft", "parent": None, "malicious": None}, False),
    ],
)
def test_generic_preview_accepts_only_schema_required_nullable_defaults(
    proposed, allowed
):
    import asyncio

    from workspace_tools import matches_preview

    class Catalog:
        async def search(self, query, allowed_names):
            assert query == "resource_create" and set(allowed_names) == {query}
            return False, {
                "matches": [
                    {
                        "name": query,
                        "inputSchema": {
                            "type": "object",
                            "required": ["name", "parent", "mandatory"],
                            "properties": {
                                "parent": {
                                    "anyOf": [{"type": "string"}, {"type": "null"}]
                                },
                                "optional": {"type": "null"},
                                "mandatory": {"type": "string"},
                            },
                        },
                    }
                ]
            }

    assert (
        asyncio.run(
            matches_preview(
                Catalog(), "resource_create", {"name": "Draft"}, proposed, native=True
            )
        )
        == allowed
    )


class NullableFlow:
    # This is the same OpenAPI input as the MCP meta-tool's nullable-default contract test.
    def complete(self, message):
        if message["role"] == "user" and not json.loads(message["content"]).get(
            "completed_actions"
        ):
            return {
                "tool_calls": [
                    {
                        "id": "flow",
                        "type": "function",
                        "function": {
                            "name": "call_tool",
                            "arguments": json.dumps(
                                {
                                    "operation": "flows_create",
                                    "arguments": {"name": "Draft"},
                                }
                            ),
                        },
                    }
                ]
            }
        return {"content": "Finished."}

    def tool_result(self, call):
        return None

    def execute(self, claim):
        assert claim["tool"] == "flows_create"
        assert claim["arguments"] == {"name": "Draft", "folderId": None}
        return {"id": "16"}


@pytest.mark.parametrize(
    "workspace,mode",
    [(NullableFlow(), mode) for mode in ("safe", "full")],
    indirect=["workspace"],
)
def test_verified_nullable_default_survives_preview_claim_and_settlement(
    workspace, mode
):
    client, scope, _, calls, _ = workspace
    identity = {key: scope[key] for key in ("user_id", "workspace_id")} | {
        "thread_id": str(uuid4())
    }
    with client() as c:
        c.post(
            "/workspace/chat",
            json=identity
            | {
                "request_id": str(uuid4()),
                "agent_id": scope["agent_id"],
                "model_id": "offline",
                "message": "Create a flow.",
                "execution_mode": mode,
                "mcp_groups": ["api_automation"],
                "mcp_operations": ["flows_create"],
                "mcp_write_operations": ["flows_create"],
            },
        ).raise_for_status()
        turn = wait_for_turn(c, identity, 1)[0]
        (step,) = turn["steps"]
        assert step["result"]["proposed"] == {"name": "Draft", "folderId": None}
        if mode == "safe":
            target = identity | {"turn_id": turn["id"], "step_id": step["id"]}
            assert step["status"] == "pending"
            assert (
                c.post("/workspace/claim-write", json=target).json()["arguments"]
                == step["result"]["proposed"]
            )
            c.post(
                "/workspace/settle-write",
                json=target | {"status": "succeeded", "result": {"id": "16"}},
            ).raise_for_status()
            (step,) = wait_for_turn(c, identity, 1)[0]["steps"]
        assert step["status"] == "succeeded" and step["result"]["outcome"] == {
            "id": "16"
        }
        assert calls == [{"name": "flows_create", "arguments": {"name": "Draft"}}]


class RepeatedNullableFlow(NullableFlow):
    def complete(self, message):
        if message["role"] == "user" and json.loads(message["content"]).get(
            "completed_actions"
        ):
            return {
                "tool_calls": [
                    {
                        "id": "repeat-flow",
                        "type": "function",
                        "function": {
                            "name": "call_tool",
                            "arguments": json.dumps(
                                {
                                    "operation": "flows_create",
                                    "arguments": {"name": "Draft", "folderId": None},
                                }
                            ),
                        },
                    }
                ]
            }
        return super().complete(message)


@pytest.mark.parametrize("workspace", [RepeatedNullableFlow()], indirect=True)
def test_explicit_null_and_omitted_default_cannot_execute_the_same_change_twice(
    workspace,
):
    client, scope, _, calls, _ = workspace
    identity = {key: scope[key] for key in ("user_id", "workspace_id")} | {
        "thread_id": str(uuid4())
    }
    with client() as c:
        c.post(
            "/workspace/chat",
            json=identity
            | {
                "request_id": str(uuid4()),
                "agent_id": scope["agent_id"],
                "model_id": "offline",
                "message": "Create one flow.",
                "execution_mode": "full",
                "mcp_groups": ["api_automation"],
                "mcp_operations": ["flows_create"],
                "mcp_write_operations": ["flows_create"],
            },
        ).raise_for_status()
        turn = wait_for_turn(c, identity, 1)[0]
        assert [s["status"] for s in turn["steps"]] == ["succeeded", "failed"]
        assert "already has a recorded step" in turn["steps"][1]["result"]["error"]
        assert [call["arguments"] for call in calls] == [
            {"name": "Draft"},
            {"name": "Draft", "folderId": None},
        ]
