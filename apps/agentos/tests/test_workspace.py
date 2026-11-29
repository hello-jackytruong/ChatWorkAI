import asyncio
import json
import os
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from agno.models.openai import OpenAIChat
from fastapi.testclient import TestClient
from pilot import create_app, runtime_url
from sqlalchemy import create_engine, text, update
from workspace import WorkspaceRuntime
from workspace_storage import start_turn, workspace_steps, workspace_turns


def oracle(payload):
    return {
        "id": "local-completion",
        "object": "chat.completion",
        "created": 1,
        "model": "offline",
        "choices": [
            {
                "index": 0,
                "finish_reason": "tool_calls" if "tool_calls" in payload else "stop",
                "message": {"role": "assistant", **payload},
            }
        ],
    }


@pytest.fixture
def workspace():
    if not os.environ.get("AGENTOS_TEST_POSTGRES"):
        pytest.skip("Requires the isolated chatwork_agentos test database")
    engine = create_engine(runtime_url(), pool_size=4, max_overflow=0)
    scope = {
        "workspace_id": str(uuid4().int % 10**18),
        "user_id": "member",
        "agent_id": "51",
    }
    secret = "local-workspace-test-secret-32-bytes"
    calls, requests = [], []
    interrupted = False

    def provider(request):
        nonlocal interrupted
        body = json.loads(request.content)
        requests.append(body)
        msg = body["messages"][-1]
        if (
            msg["role"] == "tool"
            and "interrupt" in str(body["messages"])
            and not interrupted
        ):
            interrupted = True
            raise asyncio.CancelledError
        if "provider error" in msg["content"]:
            return httpx.Response(
                400, json={"error": {"message": "fixture model rejected"}}
            )
        if msg["role"] != "tool" and "prepare tag" in msg["content"]:
            return httpx.Response(
                200,
                json=oracle(
                    {
                        "tool_calls": [
                            {
                                "id": "prepare-tag",
                                "type": "function",
                                "function": {
                                    "name": "create_tag",
                                    "arguments": '{"name":"QA tag"}',
                                },
                            }
                        ],
                    }
                ),
            )
        if msg["role"] != "tool" and "workspace count" in msg["content"]:
            return httpx.Response(
                200,
                json=oracle(
                    {
                        "tool_calls": [
                            {
                                "id": f"count-{index}",
                                "type": "function",
                                "function": {
                                    "name": "count_contacts",
                                    "arguments": "{}",
                                },
                            }
                            for index in range(1 + ("repeat" in msg["content"]))
                        ]
                    }
                ),
            )
        return httpx.Response(200, json=oracle({"content": "There are 42 contacts."}))

    def builder(request):
        if request.url.host == "builder":
            assert request.headers["Authorization"] == "Bearer " + secret
            assert request.url.path == "/api/internal/agentos/mcp-credential"
            body = json.loads(request.content)
            assert {key: body[key] for key in scope} == scope
            assert body["access"] == "read"
            return httpx.Response(200, json={"access_token": "delegated-fixture"})
        assert request.url.host == "mcp"
        assert request.headers["authorization"] == "Bearer delegated-fixture"
        assert request.headers["x-workspace-id"] == scope["workspace_id"]
        if request.method == "DELETE":
            return httpx.Response(200)
        payload = json.loads(request.content)
        if payload["method"] == "initialize":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {"protocolVersion": "2025-11-25"},
                },
                headers={"Mcp-Session-Id": "fixture-session"},
            )
        assert request.headers["Mcp-Session-Id"] == "fixture-session"
        if payload["method"] == "notifications/initialized":
            return httpx.Response(202)
        assert payload["method"] == "tools/call"
        assert payload["params"]["name"] == "call_tool"
        call = payload["params"]["arguments"]
        calls.append(call)
        assert "_confirm" not in call["arguments"]
        if call["name"] == "tags_create":
            result = {
                "isError": True,
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(
                            {
                                "code": "CONFIRMATION_REQUIRED",
                                "tool": "tags_create",
                                "proposed": {"name": "QA tag"},
                            }
                        ),
                    }
                ],
            }
        else:
            assert call["name"] == "analytics_unique_contact_profiles_count"
            result = {"content": [{"type": "text", "text": '{"count":42}'}]}
        return httpx.Response(
            200, json={"jsonrpc": "2.0", "id": payload["id"], "result": result}
        )

    def model(_):
        return OpenAIChat(
            id="offline",
            api_key="fixture",
            base_url="http://offline.invalid/v1",
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(provider)),
        )

    def client():
        return TestClient(
            create_app(
                engine=engine,
                secret=secret,
                workspace_ids={scope["workspace_id"]},
                builder_url="http://builder",
                model_factory=model,
                private_transport=httpx.MockTransport(builder),
            ),
            headers={"Authorization": "Bearer " + secret},
        )

    yield client, scope, requests, calls, engine
    engine.dispose()


def wait_for_turn(client, identity, count):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        response = client.post("/workspace/history", json=identity)
        assert response.status_code == 200, response.text
        turns = response.json()["turns"]
        if len(turns) == count and turns[-1]["status"] != "thinking":
            return turns
        time.sleep(0.1)
    pytest.fail("the workspace turn did not complete")


def test_workspace_turn_preserves_the_agent_and_model_used():
    row = {
        "id": str(uuid4()),
        "request": "How many contacts today?",
        "state": "answered",
        "text": "42 contacts",
        "native_id": None,
        "config": {
            "scope": {"agent_id": "51"},
            "agent_name": "Operations",
            "model_id": "gpt-4o-mini",
        },
    }
    turn = WorkspaceRuntime.turn_view(row)
    assert (turn["agent_id"], turn["agent_name"], turn["model_id"]) == (
        "51", "Operations", "gpt-4o-mini"
    )

    row["config"].pop("agent_name")
    assert WorkspaceRuntime.turn_view(row)["agent_name"] is None


def test_workspace_chat_is_scoped_durable_idempotent_and_uses_tools(workspace):
    client, scope, requests, calls, _ = workspace
    owner = {key: value for key, value in scope.items() if key != "agent_id"}
    identity = owner | {"thread_id": str(uuid4())}
    payload = identity | {
        "agent_id": scope["agent_id"],
        "request_id": str(uuid4()),
        "model_id": "offline",
        "message": "workspace count",
    }
    with client() as c:
        assert c.post("/workspace/list", json=owner).json() == {"threads": []}
        assert (
            c.post(
                "/workspace/chat",
                headers={"Authorization": "Bearer invalid"},
                json=payload,
            ).status_code
            == 401
        )
        first = c.post("/workspace/chat", json=payload)
        assert first.status_code == 200, first.text
        assert first.json()["turns"][0]["status"] == "thinking"
        assert (
            c.post("/workspace/chat", json=payload).json()["turns"][0]["id"]
            == first.json()["turns"][0]["id"]
        )
        assert (
            c.post(
                "/workspace/chat", json=payload | {"message": "different"}
            ).status_code
            == 409
        )
        turns = wait_for_turn(c, identity, 1)
        assert turns[0]["text"] == "There are 42 contacts."
        assert turns[0]["steps"] == [
            {"tool": "count_contacts", "status": "succeeded", "result": {"count": 42}}
        ]
        assert len(calls) == 1
    with client() as c:
        assert c.post("/workspace/list", json=owner).json() == {
            "threads": [{"id": identity["thread_id"], "title": "workspace count"}]
        }
        for field in ("user_id",):
            other = identity | {field: "52"}
            assert c.post("/workspace/history", json=other).json() == {"turns": []}
            assert (
                c.post("/workspace/chat", json=payload | {field: "52"}).status_code
                == 404
            )
        other_agent = identity | {"agent_id": "52"}
        assert len(c.post("/workspace/history", json=other_agent).json()["turns"]) == 1
        assert (
            c.post("/workspace/list", json=scope | {"workspace_id": "0"}).status_code
            == 403
        )
        assert (
            c.post(
                "/workspace/chat",
                json=payload | {"request_id": str(uuid4()), "message": "Follow up"},
            ).status_code
            == 200
        )
        turns = wait_for_turn(c, identity, 2)
        assert [turn["request"] for turn in turns] == ["workspace count", "Follow up"]
        assert "There are 42 contacts." in str(requests[-1]["messages"])


def test_pending_workspace_turn_recovers_without_browser_poll_and_limits_repeat(
    workspace,
):
    client, scope, requests, calls, engine = workspace
    owner = {key: value for key, value in scope.items() if key != "agent_id"}
    thread_id = str(uuid4())
    config = {
        "scope": scope,
        "model_id": "offline",
        "workspace_timezone": "Asia/Ho_Chi_Minh",
        "request_time": "2026-11-29T14:30:00+07:00",
    }
    # Persist the ChatWork turn immediately before restarting the runtime. This
    # simulates losing the HTTP response before submitting to Agno.
    with client(), engine.begin() as conn:
        row = start_turn(
            conn, owner, thread_id, str(uuid4()), "workspace count repeat", config
        )
        assert row["native_id"] is None
    with client() as c:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            with engine.connect() as conn:
                state = conn.scalar(
                    workspace_turns.select()
                    .with_only_columns(workspace_turns.c.state)
                    .where(workspace_turns.c.id == row["id"])
                )
            if state == "answered":
                break
            time.sleep(0.1)
        assert state == "answered", "background recovery failed without UI polling"
        turns = c.post(
            "/workspace/history", json=owner | {"thread_id": thread_id}
        ).json()["turns"]
        assert len(turns) == 1
        assert [step["tool"] for step in turns[0]["steps"]] == ["count_contacts"]
        assert len(calls) == 1
        assert "2026-11-29T14:30:00+07:00" in str(requests[0]["messages"])
        assert "already been attempted" in str(requests[-1]["messages"])


def test_interrupted_read_reuses_completed_tool_once_after_native_grace(workspace):
    client, scope, _requests, calls, engine = workspace
    identity = scope | {"thread_id": str(uuid4())}
    payload = identity | {
        "request_id": str(uuid4()),
        "model_id": "offline",
        "message": "workspace count interrupt",
    }
    with client() as c:
        initial = c.post("/workspace/chat", json=payload).json()["turns"][0]
        assert initial["agentos_run_id"]
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            with engine.connect() as conn:
                err = conn.scalar(
                    text("SELECT error FROM agno.agno_jobs WHERE id=:id"),
                    {"id": initial["agentos_run_id"]},
                )
            if err == "interrupted by worker shutdown":
                break
            time.sleep(0.1)
        assert err == "interrupted by worker shutdown"
        pending = c.post("/workspace/history", json=identity).json()["turns"][0]
        assert pending["status"] == "thinking", "do not bypass native requeue grace"
        assert pending["steps"][0]["result"] == {"count": 42}

    # Age the completion timestamp beyond Agno's lock grace to avoid a long
    # real-time wait while still testing a genuine queue cancellation/requeue.
    with engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE agno.agno_jobs SET completed_at=completed_at-3600 WHERE id=:id"
            ),
            {"id": initial["agentos_run_id"]},
        )
    with client() as c:
        recovered = wait_for_turn(c, identity, 1)[0]
        assert recovered["status"] == "answered"
        assert recovered["id"] == initial["id"]
        assert recovered["agentos_run_id"] == initial["agentos_run_id"]
        assert len(calls) == 1
        with engine.connect() as conn:
            assert (
                conn.scalar(
                    text("SELECT attempt FROM agno.agno_jobs WHERE id=:id"),
                    {"id": recovered["agentos_run_id"]},
                )
                == 2
            )

        assert (
            c.post(
                "/workspace/chat",
                json=payload
                | {"request_id": str(uuid4()), "message": "provider error"},
            ).status_code
            == 200
        )
        failed = wait_for_turn(c, identity, 2)[-1]
        assert failed["status"] == "failed"
        with engine.connect() as conn:
            assert (
                conn.scalar(
                    text("SELECT max_attempts FROM agno.agno_jobs WHERE id=:id"),
                    {"id": failed["agentos_run_id"]},
                )
                == 1
            )


def test_orphaned_native_ticket_releases_the_thread(workspace):
    client, scope, _, _, engine = workspace
    owner = {key: value for key, value in scope.items() if key != "agent_id"}
    thread_id = str(uuid4())
    identity = owner | {"thread_id": thread_id}
    config = {
        "scope": scope,
        "model_id": "offline",
        "workspace_timezone": "UTC",
        "request_time": "2026-11-29T07:30:00+00:00",
    }
    with client() as c, engine.begin() as conn:
        row = start_turn(conn, owner, thread_id, str(uuid4()), "orphaned", config)
        native_id = str(uuid4())
        conn.execute(
            workspace_turns.update()
            .where(workspace_turns.c.id == row["id"])
            .values(native_id=native_id)
        )
        # Publish the saved reference but start its grace with the current
        # clock, then use the persisted age to test the expiration boundary.
        conn.commit()
        pending = c.post("/workspace/history", json=identity).json()["turns"][0]
        assert pending["status"] == "thinking"
    with engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE chatwork_workspace_turn SET created=now()-INTERVAL '11 minutes' WHERE id=:id"
            ),
            {"id": row["id"]},
        )
    with client() as c:
        failed = wait_for_turn(c, identity, 1)[0]
        assert failed["status"] == "failed"
        assert failed["agentos_run_id"] == native_id
        assert (
            c.post(
                "/workspace/chat",
                json=identity
                | {
                    "agent_id": scope["agent_id"],
                    "model_id": "offline",
                    "request_id": str(uuid4()),
                    "message": "next",
                },
            ).status_code
            == 200
        )


def test_follow_up_context_keeps_exact_prior_inbound_window(workspace):
    client, scope, _, _, engine = workspace
    owner = {key: value for key, value in scope.items() if key != "agent_id"}
    thread_id = str(uuid4())
    time_range = {
        "from": "2026-11-29T00:00:00.000Z",
        "to": "2026-11-30T00:00:00.000Z",
        "timezone": "Asia/Ho_Chi_Minh",
    }
    with client(), engine.begin() as conn:
        row = start_turn(
            conn, owner, thread_id, str(uuid4()), "Hôm nay có ai nhắn?", {}
        )
        conn.execute(
            workspace_turns.update()
            .where(workspace_turns.c.id == row["id"])
            .values(state="answered", text="86 khách.")
        )
        conn.execute(
            text("""INSERT INTO chatwork_workspace_step (id, turn_id, tool, fingerprint, status, result)
        VALUES (:id, :turn, 'count_inbound_contacts', 'fixture', 'succeeded', CAST(:result AS jsonb))
        """),
            {
                "id": str(uuid4()),
                "turn": row["id"],
                "result": json.dumps(time_range | {"total": 86}),
            },
        )
        followup = start_turn(
            conn, owner, thread_id, str(uuid4()), "Trong đó còn ai chờ?", {}
        )
        assert followup["config"]["previous_turns"][0]["inbound_ranges"] == [time_range]
        # Keep this fixture off the queue. The test is only checking persisted context.
        conn.execute(
            workspace_turns.update()
            .where(workspace_turns.c.id == followup["id"])
            .values(state="answered")
        )


def test_workspace_write_preview_can_only_be_claimed_and_settled_once_by_owner(
    workspace,
):
    client, scope, _, calls, engine = workspace
    owner = {key: value for key, value in scope.items() if key != "agent_id"}
    identity = owner | {"thread_id": str(uuid4())}
    with client() as c:
        response = c.post(
            "/workspace/chat",
            json=identity
            | {
                "agent_id": scope["agent_id"],
                "request_id": str(uuid4()),
                "model_id": "offline",
                "message": "prepare tag",
            },
        )
        assert response.status_code == 200, response.text
        turn = wait_for_turn(c, identity, 1)[0]
        assert calls == [{"name": "tags_create", "arguments": {"name": "QA tag"}}]
        (step,) = turn["steps"]
        assert step["status"] == "pending"
        assert step["result"]["proposed"] == {"name": "QA tag"}
        decision = identity | {"turn_id": turn["id"], "step_id": step["id"]}
        assert (
            c.post(
                "/workspace/claim-write", json=decision | {"user_id": "other"}
            ).status_code
            == 404
        )
        assert (
            c.post(
                "/workspace/settle-write", json=decision | {"status": "succeeded"}
            ).status_code
            == 409
        )
        claim = c.post("/workspace/claim-write", json=decision)
        assert claim.status_code == 200, claim.text
        assert claim.json() == {
            "tool": "tags_create",
            "arguments": {"name": "QA tag"},
            "agent_id": scope["agent_id"],
        }
        assert c.post("/workspace/claim-write", json=decision).status_code == 409
        with engine.begin() as conn:
            conn.execute(
                update(workspace_steps)
                .where(workspace_steps.c.id == step["id"])
                .values(
                    result=step["result"]
                    | {
                        "claimedAt": (
                            datetime.now(UTC) - timedelta(minutes=3)
                        ).isoformat()
                    },
                )
            )
        stale = c.post("/workspace/history", json=identity).json()["turns"][0]["steps"][
            0
        ]
        assert stale["status"] == "unknown"
        assert c.post("/workspace/claim-write", json=decision).status_code == 409
        settle = decision | {"status": "succeeded", "result": {"id": "123"}}
        assert c.post("/workspace/settle-write", json=settle).status_code == 200
        assert c.post("/workspace/settle-write", json=settle).status_code == 409
        stored = c.post("/workspace/history", json=identity).json()["turns"][0][
            "steps"
        ][0]
        assert stored["status"] == "succeeded"
        assert stored["result"]["outcome"] == {"id": "123"}
        assert stored["result"]["proposed"] == {"name": "QA tag"}
        assert len(calls) == 1
