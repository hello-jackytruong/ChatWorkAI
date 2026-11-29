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
from sqlalchemy import create_engine, text, update

from pilot import create_app, runtime_url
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
def workspace(request):
    peer = getattr(request, "param", None)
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
        msg = body["messages"][-1]
        schema = body.get("response_format", {}).get("json_schema", {})
        if schema.get("name") == "ReplyAssessment":
            source = json.loads(msg["content"])
            assert not body.get("tools")
            indices = [
                i
                for i, step in enumerate(source["evidence"])
                if step["status"] == "succeeded"
            ]
            supported = source["reply_review"] != "Envoyé, tout est réglé."
            verdict = {
                "kind": "workspace_result" if indices else "conversation",
                "supported": supported,
                "evidence": indices,
            }
            return httpx.Response(200, json=oracle({"content": json.dumps(verdict)}))
        if schema.get("name") == "MemberMemoryDecision":
            source = json.loads(msg["content"])
            assert not body.get("tools")
            assert set(source) == {"memory_candidate", "replaces"}
            decision = (
                "save"
                if source["memory_candidate"]
                in {PreferencePeer.statement, PreferencePeer.novel}
                else "skip"
            )
            return httpx.Response(
                200, json=oracle({"content": json.dumps({"decision": decision})})
            )
        requests.append(body)
        if peer:
            reply = peer.complete(msg)
            if reply:
                return httpx.Response(200, json=oracle(reply))
        if (
            msg["role"] == "tool"
            and "interrupt" in str(body["messages"])
            and not interrupted
        ):
            interrupted = True
            raise asyncio.CancelledError
        if msg["role"] == "user":
            context = json.loads(msg["content"])
            if context["member_request"] == "What is my preference?":
                preferences = context["member_preferences"]
                answer = (
                    "Preference from context: " + ", ".join(preferences)
                    if preferences
                    else "No saved preference."
                )
                return httpx.Response(200, json=oracle({"content": answer}))
        if "provider error" in msg["content"]:
            return httpx.Response(
                400, json={"error": {"message": "fixture model rejected"}}
            )
        if msg["role"] != "tool" and "delivery status" in msg["content"]:
            return httpx.Response(
                200,
                json=oracle(
                    {
                        "tool_calls": [
                            {
                                "id": "inspect",
                                "type": "function",
                                "function": {
                                    "name": "get_message_delivery",
                                    "arguments": "{}",
                                },
                            }
                        ]
                    }
                ),
            )
        if msg["role"] != "tool" and "send hello" in msg["content"]:
            return httpx.Response(
                200,
                json=oracle(
                    {
                        "tool_calls": [
                            {
                                "id": "send-preview",
                                "type": "function",
                                "function": {
                                    "name": "prepare_message",
                                    "arguments": json.dumps(
                                        {
                                            "text": "Hello",
                                            "conversation_id": "23",
                                            "contact_id": "31",
                                            "contact_inbox_id": "33",
                                        }
                                    ),
                                },
                            }
                        ]
                    }
                ),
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
            body = json.loads(request.content)
            if request.url.path == "/api/internal/agentos/workspace-tools":
                args = body["arguments"]
                if body["tool"] == "prepare_tag_contact":
                    assert args == {"contactId": "31"}
                    return httpx.Response(
                        200, json={"result": {"contactId": "31", "contactName": "Mai"}}
                    )
                if body["tool"] == "prepare_message":
                    assert args == {
                        "text": "Hello",
                        "conversationId": "23",
                        "contactId": "31",
                        "contactInboxId": "33",
                    }
                    return httpx.Response(
                        200,
                        json={
                            "result": {
                                "proposed": {
                                    "conversationId": "23",
                                    "text": "Hello",
                                    "clientId": "55",
                                    "inboxId": "44",
                                },
                                "currentState": {
                                    "contactInboxId": "33",
                                    "contactId": "31",
                                    "conversationId": "23",
                                    "accountId": "40",
                                    "inboxId": "44",
                                    "channel": "zaloAccount",
                                    "version": "a" * 64,
                                    **(
                                        peer.recipient_labels
                                        if peer
                                        else {
                                            "name": "Customer",
                                            "inboxName": "Support",
                                        }
                                    ),
                                },
                            }
                        },
                    )
                assert body["tool"] == "inspect_message_delivery"
                assert (
                    args["clientId"] == "55"
                    and args["recipient"]["contactInboxId"] == "33"
                )
                return httpx.Response(
                    200,
                    json={
                        "result": {
                            "commandId": "55",
                            "status": "succeeded",
                            "receipt": "channel-ack-15",
                            "messageId": "61",
                        }
                    },
                )
            assert request.url.path == "/api/internal/agentos/mcp-credential"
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
        if payload["params"]["name"] == "search_tools":
            search = payload["params"]["arguments"]
            assert (
                search["candidateNames"] == ["flows_create"]
                and search["query"] == "flows_create"
            )
            definition = {
                "name": "flows_create",
                "inputSchema": {
                    "type": "object",
                    "required": ["name", "folderId"],
                    "properties": {
                        "name": {"type": "string"},
                        "folderId": {"anyOf": [{"type": "string"}, {"type": "null"}]},
                    },
                },
            }
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps({"matches": [definition]}),
                            }
                        ]
                    },
                },
            )
        assert payload["params"]["name"] == "call_tool"
        call = payload["params"]["arguments"]
        calls.append(call)
        assert "_confirm" not in call["arguments"]
        peer_data = peer.tool_result(call) if peer else None
        if peer_data is not None:
            result = {"content": [{"type": "text", "text": json.dumps(peer_data)}]}
        elif call["name"] in {
            "tags_create",
            "messages_create",
            "folders_create",
            "folders_update",
            "flows_create",
        }:
            result = {
                "isError": True,
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(
                            {
                                "code": "CONFIRMATION_REQUIRED",
                                "tool": call["name"],
                                "proposed": (
                                    {"folderId": None}
                                    if call["name"] == "flows_create"
                                    else {}
                                )
                                | call["arguments"],
                                **(
                                    {"currentStateUnavailable": "no read operation"}
                                    if call["name"] == "folders_create"
                                    else {}
                                ),
                                **(
                                    {"currentState": {"name": "Draft"}}
                                    if call["name"] == "folders_update"
                                    else {}
                                ),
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
        async def authority(request):
            if (
                request.url.path == "/api/internal/agentos/workspace-tools"
                and json.loads(request.content).get("tool") == "execute_write"
            ):
                assert request.headers["Authorization"] == "Bearer " + secret
                data = json.loads(request.content)
                data.pop("tool")
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app),
                    base_url="http://runtime",
                    headers={"Authorization": "Bearer " + secret},
                ) as runtime:
                    claim = await runtime.post(
                        "/workspace/claim-authorized-write", json=data
                    )
                    if claim.status_code != 200:
                        return httpx.Response(claim.status_code)
                    outcome = peer.execute(claim.json())
                    settled = await runtime.post(
                        "/workspace/settle-write",
                        json=data | {"status": "succeeded", "result": outcome},
                    )
                    settled.raise_for_status()
                return httpx.Response(200, json={"status": "succeeded"})
            return builder(request)

        app = create_app(
            engine=engine,
            secret=secret,
            workspace_ids={scope["workspace_id"], scope["workspace_id"] + "9"},
            builder_url="http://builder",
            model_factory=model,
            private_transport=httpx.MockTransport(authority),
        )
        return TestClient(app, headers={"Authorization": "Bearer " + secret})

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
        "51",
        "Operations",
        "gpt-4o-mini",
    )

    row["config"].pop("agent_name")
    assert WorkspaceRuntime.turn_view(row)["agent_name"] is None


class UnsupportedCompletionPeer:
    def complete(self, message):
        return {"content": "Envoyé, tout est réglé."}


@pytest.mark.parametrize("workspace", [UnsupportedCompletionPeer()], indirect=True)
def test_unsupported_semantic_outcome_is_never_published_in_chat(workspace):
    client, scope, _, calls, _ = workspace
    thread = scope | {"thread_id": str(uuid4())}
    with client() as c:
        c.post(
            "/workspace/chat",
            json=thread
            | {
                "request_id": str(uuid4()),
                "model_id": "offline",
                "message": "Préviens le client de notre retard.",
            },
        ).raise_for_status()
        turn = wait_for_turn(c, thread, 1)[0]
        assert turn["text"] == ""
        assert turn["status"] == "answered"
        assert not calls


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


def wait_for_worker_interruption(engine, job_id):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        with engine.connect() as conn:
            err = conn.scalar(
                text("SELECT error FROM agno.agno_jobs WHERE id=:id"),
                {"id": job_id},
            )
        if err == "interrupted by worker shutdown":
            return
        time.sleep(0.1)
    pytest.fail("Agno did not record the worker interruption")


def expire_worker_lock_grace(engine, job_id):
    # Age the completion timestamp beyond Agno's lock grace to avoid a long
    # real-time wait while still testing a genuine queue cancellation/requeue.
    with engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE agno.agno_jobs SET completed_at=completed_at-3600 WHERE id=:id"
            ),
            {"id": job_id},
        )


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
        wait_for_worker_interruption(engine, initial["agentos_run_id"])
        pending = c.post("/workspace/history", json=identity).json()["turns"][0]
        assert pending["status"] == "thinking", "do not bypass native requeue grace"
        assert pending["steps"][0]["result"] == {"count": 42}

    expire_worker_lock_grace(engine, initial["agentos_run_id"])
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


def test_member_memory_is_owned_and_revisions_replace_stale_context(workspace):
    client, scope, requests, _, _ = workspace
    owner = {k: scope[k] for k in ("workspace_id", "user_id")}
    source = str(uuid4())
    new_thread = str(uuid4())
    remember = {
        **scope,
        "thread_id": source,
        "request_id": str(uuid4()),
        "model_id": "offline",
        "message": "Nhớ gọi tôi là anh",
    }
    with client() as c:
        saved = c.post("/workspace/chat", json=remember).json()["turns"][0]
        assert saved.get("memory_status") == "saved"
        assert not requests
        assert (
            c.post("/workspace/chat", json=remember).json()["turns"][0]["id"]
            == saved["id"]
        )
        (entry,) = c.post("/workspace/memory", json=owner).json()["memories"]
        assert entry["value"] == "gọi tôi là anh"
        assert (entry["sourceThreadId"], entry["sourceTurnId"]) == (source, saved["id"])
        separate_workspace = owner | {"workspace_id": owner["workspace_id"] + "9"}
        assert c.post("/workspace/memory", json=separate_workspace).json() == {
            "memories": []
        }
        other = owner | {"user_id": "another-member"}
        assert c.post("/workspace/memory", json=other).json() == {"memories": []}
        assert (
            c.post(
                "/workspace/forget-memory", json=other | {"memory_id": entry["id"]}
            ).status_code
            == 404
        )
    with client() as c:

        def ask(question):
            req = remember | {
                "thread_id": new_thread,
                "agent_id": "93",
                "request_id": str(uuid4()),
                "message": question,
            }
            c.post("/workspace/chat", json=req).raise_for_status()
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                c.post(
                    "/workspace/history", json=owner | {"thread_id": new_thread}
                ).raise_for_status()
                if requests and question in str(requests[-1]["messages"]):
                    return json.loads(requests[-1]["messages"][-1]["content"])
                time.sleep(0.05)
            pytest.fail("no provider request")

        # More ordinary turns than the four-turn model history window.
        for index in range(10):
            c.post(
                "/workspace/chat",
                json=remember
                | {"request_id": str(uuid4()), "message": f"Follow-up {index}"},
            ).raise_for_status()
            wait_for_turn(c, owner | {"thread_id": source}, index + 2)
        first = ask("first query mentioning obsolete anh")
        assert first["member_preferences"] == ["gọi tôi là anh"]
        wait_for_turn(c, owner | {"thread_id": new_thread}, 1)
        edit = owner | {"memory_id": entry["id"], "value": "gọi tôi là chị"}
        assert c.post("/workspace/edit-memory", json=edit).status_code == 200
        second = ask("second query")
        assert second["member_preferences"] == ["gọi tôi là chị"]
        assert "obsolete anh" not in str(second["previous_turns"])
        wait_for_turn(c, owner | {"thread_id": new_thread}, 2)
        assert (
            c.post(
                "/workspace/forget-memory", json=owner | {"memory_id": entry["id"]}
            ).status_code
            == 200
        )
        assert (
            c.post("/workspace/chat", json=remember).json()["turns"][0]["id"]
            == saved["id"]
        )
        third = ask("third query")
        assert third["member_preferences"] == []
        assert "gọi tôi là" not in str(third)
        assert c.post("/workspace/memory", json=owner).json()["memories"] == []


class PreferencePeer:
    statement = "Lần sau gọi là sếp nha"
    novel = "Mis informes semanales me resultan más útiles con los riesgos primero."
    customer = "She wrote: “Call me Boss.”"
    attributed = "The customer said he wants his weekly reports sorted by risk."
    uncertain = "Perhaps I would enjoy those sorts of reports someday."
    unrelated = "Who messaged today?"

    def complete(self, message):
        if message["role"] != "user":
            return {"content": "Done."}
        request = json.loads(message["content"])["member_request"]
        evidence, replaces = {
            self.statement: (self.statement, "gọi tôi là anh"),
            self.novel: (self.novel, None),
            self.customer: (self.customer, None),
            self.attributed: (self.attributed, None),
            self.uncertain: (self.uncertain, None),
            self.unrelated: ("Call me Boss.", None),
        }.get(request, (None, None))
        if evidence is None:
            return None
        return {
            "tool_calls": [
                {
                    "id": "personal-preference",
                    "type": "function",
                    "function": {
                        "name": "save_member_preference",
                        "arguments": json.dumps(
                            {
                                "statement": evidence,
                                "replaces": replaces,
                            }
                        ),
                    },
                }
            ]
        }

    def tool_result(self, call):
        return None


@pytest.mark.parametrize("workspace", [PreferencePeer()], indirect=True)
def test_semantic_preference_tool_requires_current_member_evidence(workspace):
    client, scope, _, _, _ = workspace
    owner = {key: scope[key] for key in ("workspace_id", "user_id")}
    identity = owner | {"thread_id": str(uuid4())}
    with client() as c:

        def ask(message, count):
            result = c.post(
                "/workspace/chat",
                json=identity
                | scope
                | {
                    "request_id": str(uuid4()),
                    "model_id": "offline",
                    "message": message,
                },
            )
            result.raise_for_status()
            return wait_for_turn(c, identity, count)[-1]

        def memories():
            result = c.post("/workspace/memory", json=owner)
            result.raise_for_status()
            return result.json()["memories"]

        ask("Nhớ gọi tôi là anh", 1)
        original = memories()[0]
        correction = ask(PreferencePeer.statement, 2)
        assert correction.get("memory_status") == "saved"
        assert [(s["tool"], s["status"]) for s in correction["steps"]] == [
            ("save_member_preference", "succeeded")
        ]
        (address,) = memories()
        assert address["id"] == original["id"]
        assert address["sourceTurnId"] == correction["id"]
        assert address["value"] == PreferencePeer.statement
        assert ask(PreferencePeer.novel, 3).get("memory_status") == "saved"
        assert ask(PreferencePeer.customer, 4).get("memory_status") is None
        assert ask(PreferencePeer.unrelated, 5).get("memory_status") is None
        assert ask(PreferencePeer.attributed, 6).get("memory_status") is None
        assert ask(PreferencePeer.uncertain, 7).get("memory_status") is None
        assert [m["value"] for m in memories()] == [
            PreferencePeer.statement,
            PreferencePeer.novel,
        ]


def test_send_reconciles_same_command_after_runtime_restart_without_redispatch(
    workspace,
):
    client, scope, _, calls, _ = workspace
    owner = {key: scope[key] for key in ("workspace_id", "user_id")}
    identity = owner | {"thread_id": str(uuid4())}
    with client() as c:
        response = c.post(
            "/workspace/chat",
            json=identity
            | {
                "agent_id": scope["agent_id"],
                "request_id": str(uuid4()),
                "model_id": "offline",
                "mcp_groups": ["send"],
                "message": "send hello",
            },
        )
        assert response.status_code == 200, response.text
        turn = wait_for_turn(c, identity, 1)[0]
        (step,) = turn["steps"]
        assert step["status"] == "pending"
        assert turn["text"] == ""
        decision = identity | {"turn_id": turn["id"], "step_id": step["id"]}
        claim = c.post("/workspace/claim-write", json=decision)
        assert claim.json()["arguments"] == {
            "conversationId": "23",
            "text": "Hello",
            "clientId": "55",
            "inboxId": "44",
        }
        assert c.post("/workspace/claim-write", json=decision).status_code == 409
        assert (
            c.post(
                "/workspace/settle-write", json=decision | {"status": "succeeded"}
            ).status_code
            == 409
        )
        assert (
            c.post(
                "/workspace/settle-write", json=decision | {"status": "unknown"}
            ).status_code
            == 200
        )
    with client() as c:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            (saved,) = c.post("/workspace/history", json=identity).json()["turns"][0][
                "steps"
            ]
            if saved["status"] == "succeeded":
                break
            time.sleep(0.1)
        assert saved["result"]["outcome"] == {
            "commandId": "55",
            "receipt": "channel-ack-15",
            "messageId": "61",
        }
        assert saved["id"] == step["id"] and saved["status"] == "succeeded"
        assert c.post("/workspace/claim-write", json=decision).status_code == 409
        check = c.post(
            "/workspace/chat",
            json=identity
            | {
                "agent_id": scope["agent_id"],
                "request_id": str(uuid4()),
                "model_id": "offline",
                "message": "delivery status",
                "mcp_groups": ["read"],
            },
        )
        assert check.status_code == 200
        followup = wait_for_turn(c, identity, 2)[-1]
        (read,) = followup["steps"]
        assert read["tool"] == "get_message_delivery" and followup["text"] == ""
        receipt = read["result"]["delivery"]
        assert (
            receipt["operationId"] == step["id"]
            and receipt["receipt"] == "channel-ack-15"
        )
        assert receipt["recipient"] == {
            "conversationId": "23",
            "contactId": "31",
            "contactInboxId": "33",
            "channel": "zaloAccount",
            "inboxId": "44",
            "name": "Customer",
            "inboxName": "Support",
        }
        from workspace_storage import latest_delivery

        with workspace[4].connect() as conn:
            row = (
                conn.execute(
                    workspace_turns.select().where(
                        workspace_turns.c.id == followup["id"]
                    )
                )
                .mappings()
                .one()
            )
            assert row["config"]["previous_turns"][-1]["delivery"] == receipt
            assert (
                latest_delivery(
                    conn, followup["id"], owner | {"user_id": "different"}, step["id"]
                )
                is None
            )
            assert (
                latest_delivery(
                    conn, followup["id"], owner | {"workspace_id": "999"}, step["id"]
                )
                is None
            )
    assert [call["name"] for call in calls] == ["messages_create"]


def test_cancelling_a_send_preview_closes_it_without_dispatch(workspace):
    client, scope, _, calls, _ = workspace
    identity = {key: scope[key] for key in ("workspace_id", "user_id")} | {
        "thread_id": str(uuid4())
    }
    with client() as c:
        c.post(
            "/workspace/chat",
            json=identity
            | {
                "agent_id": scope["agent_id"],
                "request_id": str(uuid4()),
                "model_id": "offline",
                "mcp_groups": ["send"],
                "message": "send hello",
            },
        ).raise_for_status()
        turn = wait_for_turn(c, identity, 1)[0]
        (step,) = turn["steps"]
        decision = identity | {"turn_id": turn["id"], "step_id": step["id"]}
        assert (
            c.post(
                "/workspace/cancel-write", json=decision | {"user_id": "other"}
            ).status_code
            == 404
        )
        assert c.post("/workspace/cancel-write", json=decision).status_code == 200
        assert c.post("/workspace/claim-write", json=decision).status_code == 409
        stored = c.post("/workspace/history", json=identity).json()["turns"][0][
            "steps"
        ][0]
        assert stored["status"] == "canceled"
    assert len(calls) == 1 and "_confirm" not in calls[0]["arguments"]


def test_delivery_recovery_reads_the_partial_due_index(workspace):
    client, _, _, _, engine = workspace
    from workspace_delivery import pending_deliveries

    with client(), engine.begin() as conn:
        conn.execute(text("SET LOCAL enable_seqscan = off"))
        query = pending_deliveries({"11"}, datetime.now(UTC))
        plan = conn.exec_driver_sql(
            "EXPLAIN "
            + str(
                query.compile(
                    dialect=engine.dialect, compile_kwargs={"literal_binds": True}
                )
            )
        ).all()
        assert "workspace_delivery_due" in str(plan)


def test_memory_capacity_is_atomic_and_source_survives_the_history_window(workspace):
    from concurrent.futures import ThreadPoolExecutor

    from workspace_memory import MAX_PREFERENCES, save_preference

    client, scope, requests, _, engine = workspace
    owner = {key: scope[key] for key in ("workspace_id", "user_id")}
    thread_id = str(uuid4())
    identity = owner | {"thread_id": thread_id}
    chat = scope | {"thread_id": thread_id, "model_id": "offline"}
    with client() as c:

        def remember(message):
            response = c.post(
                "/workspace/chat",
                json=chat | {"request_id": str(uuid4()), "message": message},
            )
            response.raise_for_status()
            return response.json()["turns"][0]

        assert remember("/remember " + "x" * 321)["memory_status"] == "too_long"
        source = remember("/remember call me Ann")
        updated = remember("Remember to call me Mai")
        (entry,) = c.post("/workspace/memory", json=owner).json()["memories"]
        assert entry["sourceTurnId"] == updated["id"]
        assert entry["value"] == "to call me Mai"

        def add(index):
            with engine.begin() as conn:
                return save_preference(
                    conn, owner, f"unique {index}", thread_id, source["id"]
                )

        with ThreadPoolExecutor(max_workers=2) as writers:
            statuses = list(writers.map(add, range(MAX_PREFERENCES + 1)))
        assert statuses.count("saved") == MAX_PREFERENCES - 1
        assert remember("Remember another preference")["memory_status"] == "full"
        for _ in range(51):
            remember("/remember to call me Mai")
        recent = c.post("/workspace/history", json=identity).json()["turns"]
        assert updated["id"] not in {turn["id"] for turn in recent}
        recalled = c.post(
            "/workspace/history", json=identity | {"source_turn_id": updated["id"]}
        ).json()["turns"]
        assert recalled[0]["id"] == updated["id"]
        assert not requests
