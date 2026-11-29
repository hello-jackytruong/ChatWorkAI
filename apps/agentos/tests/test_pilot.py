import json
import os
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import httpx
import pytest
from agno.models.openai import OpenAIChat
from fastapi.testclient import TestClient
from fixture_model import completion
from pilot import create_app, runtime_url
from sqlalchemy import create_engine, text


def scoped_id():
    return str(uuid4().int % 10**18)


@pytest.fixture
def scenario():
    if not os.environ.get("AGENTOS_TEST_POSTGRES"):
        pytest.skip("Requires the isolated chatwork_agentos test database")
    engine = create_engine(runtime_url(), pool_size=4, max_overflow=0)
    events = []
    scope = {
        "workspace_id": scoped_id(),
        "user_id": "21",
        "conversation_id": "31",
        "contact_inbox_id": "41",
        "agent_id": "51",
    }
    secret = "local-integration-test-secret-32-bytes"

    def reply(request):
        body = json.loads(request.content)
        messages = body["messages"]
        if "EXPECT_READ_ONLY" in str(messages):
            assert not body.get("tools")
        events.append(messages)
        return httpx.Response(200, json=completion(messages))

    def model(config):
        return OpenAIChat(
            id=config.get("model_id", "unconfigured"),
            api_key="unused",
            base_url="http://offline.invalid/v1",
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(reply)),
        )

    def client():
        app = create_app(
            engine=engine,
            secret=secret,
            workspace_ids={scope["workspace_id"]},
            model_factory=model,
        )
        return TestClient(app, headers={"Authorization": "Bearer " + secret})

    yield client, scope, events
    engine.dispose()


def call(client, action, scope, **kwargs):
    if action == "chat":
        kwargs.setdefault("can_propose", True)
        kwargs.setdefault("model_id", "offline")
    r = client.post("/pilot/" + action, json=scope | kwargs)
    assert r.status_code == 200, r.text
    return r.json()


def test_read_draft_and_approve_after_restart(scenario):
    client, scope, events = scenario
    with client() as first:
        assert call(first, "status", scope)["status"] == "empty"
        answer = call(
            first,
            "chat",
            scope,
            message="Khách chọn giờ nào?",
            agent_prompt="SALES_RULE",
            sources=[{"id": "901@2026-11-29T09:00:00.000Z", "text": "An chọn 16h"}],
        )
        assert answer["status"] == "answered"
        assert answer["source_ids"] == ["901@2026-11-29T09:00:00.000Z"]
        assert answer["agentos_run_id"]
        with create_engine(runtime_url()).connect() as conn:
            assert (
                conn.scalar(
                    text("select max_attempts from agno.agno_jobs where id=:id"),
                    {"id": answer["agentos_run_id"]},
                )
                == 1
            )
        assert "SALES_RULE" in str(events[0]) and "901" in str(events[0])
        draft = call(
            first, "chat", scope, message="DRAFT_REQUEST", agent_prompt="SALES_RULE"
        )
        assert draft["status"] == "pending" and draft["draft"] == "Xác nhận lịch 16h."
        assert (
            first.post(
                "/pilot/claim",
                json=scope | {"contact_inbox_id": "999", "run_id": draft["run_id"]},
            ).status_code
            == 404
        )
    with client() as second:
        run = {"run_id": draft["run_id"]}
        assert call(second, "status", scope, **run)["status"] == "pending"
        with ThreadPoolExecutor(max_workers=2) as pool:
            claims = list(
                pool.map(
                    lambda _: call(second, "claim", scope, **run)["status"], range(2)
                )
            )
        assert sorted(claims) == ["dispatch", "dispatching"]
        result = call(
            second, "settle", scope, **run, outcome="queued", receipt="msg-123"
        )
        assert result["status"] == "queued" and result["receipt"] == "msg-123"
        assert call(second, "claim", scope, **run)["status"] == "queued"
        assert (
            call(second, "settle", scope, **run, outcome="queued", receipt="msg-123")[
                "receipt"
            ]
            == "msg-123"
        )
        assert call(second, "status", scope)["receipt"] == "msg-123"
        assert len(events) == 2
        assert (
            call(second, "settle", scope, **run, outcome="applied", receipt="msg-123")[
                "status"
            ]
            == "applied"
        )
        assert len(events) == 3
        assert '"applied"' in str(events[-1])


def test_rejection_unknown_and_scope(scenario):
    client, scope, _ = scenario
    with client() as c:
        assert c.get("/readyz").status_code == 200
        assert (
            c.post(
                "/pilot/status", headers={"Authorization": "Bearer invalid"}, json=scope
            ).status_code
            == 401
        )
        assert (
            c.post("/pilot/status", json=scope | {"workspace_id": "0"}).status_code
            == 403
        )
        assert c.get("/agents").status_code == 404
        draft = call(c, "chat", scope, message="DRAFT_REQUEST")
        rid = draft["run_id"]
        assert call(c, "reject", scope, run_id=rid)["status"] == "rejected"
        assert call(c, "claim", scope, run_id=rid)["status"] == "rejected"
        draft = call(c, "chat", scope, message="DRAFT_REQUEST")
        rid = draft["run_id"]
        assert call(c, "claim", scope, run_id=rid)["status"] == "dispatch"
        assert (
            call(c, "settle", scope, run_id=rid, outcome="unknown", receipt="timeout")[
                "status"
            ]
            == "unknown"
        )
        assert call(c, "claim", scope, run_id=rid)["status"] == "unknown"


def test_target_binding_and_stale_dispatch(scenario):
    client, scope, _ = scenario
    with client() as c:
        version = "a" * 64
        rid = call(c, "chat", scope, message="DRAFT_REQUEST", target_version=version)[
            "run_id"
        ]
        assert (
            c.post(
                "/pilot/claim", json=scope | {"run_id": rid, "target_version": "b" * 64}
            ).status_code
            == 409
        )
        assert (
            call(c, "claim", scope, run_id=rid, target_version=version)["status"]
            == "dispatch"
        )
        engine = create_engine(runtime_url())
        with engine.begin() as conn:
            conn.execute(
                text(
                    "update chatwork_pilot_job set changed=now()-interval '2 minutes' where id=:id"
                ),
                {"id": rid},
            )
        engine.dispose()
        assert call(c, "status", scope, run_id=rid)["status"] == "unknown"
        assert call(c, "chat", scope, message="Hỏi tiếp")["status"] == "answered"
        assert (
            call(c, "claim", scope, run_id=rid, target_version=version)["status"]
            == "unknown"
        )
        assert (
            call(c, "settle", scope, run_id=rid, outcome="applied", receipt="proof")[
                "status"
            ]
            == "applied"
        )
        assert (
            c.post(
                "/pilot/settle",
                json=scope | {"run_id": rid, "outcome": "failed", "receipt": "error"},
            ).status_code
            == 409
        )


def test_recover_native_acceptance_after_lost_commit(scenario, monkeypatch):
    """Restart after AgentOS accepted the job and before Builder's run link was saved."""
    import time

    import pilot

    client, scope, events = scenario
    original = pilot.update_job

    def disconnect(conn, job_id, **values):
        if "native_id" in values:
            raise RuntimeError("lost pilot connection")
        return original(conn, job_id, **values)

    with client() as first:
        with monkeypatch.context() as patch:
            patch.setattr(pilot, "update_job", disconnect)
            with pytest.raises(RuntimeError, match="lost pilot connection"):
                call(first, "chat", scope, message="What time?")
        # Lose only the acceptance acknowledgement: a claimed worker dying mid-inference
        # is a different failure, visibly failed under the one-attempt policy.
        engine = create_engine(runtime_url())
        with engine.connect() as conn:
            for _ in range(40):
                state = conn.scalar(
                    text(
                        "select q.status from agno.agno_jobs q join chatwork_pilot_job j on j.id=q.idempotency_key where j.session=:session"
                    ),
                    {"session": pilot.Scope(**scope).session()},
                )
                if state == "completed":
                    break
                time.sleep(0.1)
            assert state == "completed"
        engine.dispose()
    with client() as second:
        for _ in range(40):
            result = call(second, "status", scope)
            if result["status"] != "thinking":
                break
            time.sleep(0.25)
        assert result["status"] == "answered"
        assert len(events) == 1
        engine = create_engine(runtime_url())
        with engine.connect() as conn:
            assert (
                conn.scalar(
                    text(
                        "select count(*) from agno.agno_jobs where idempotency_key=:key"
                    ),
                    {"key": result["run_id"]},
                )
                == 1
            )
        engine.dispose()


def test_recover_committed_receipt_before_native_continuation(scenario):
    from pilot import Scope
    from storage import record_result

    client, scope, events = scenario
    with client() as first:
        draft = call(first, "chat", scope, message="DRAFT_REQUEST")
        rid = draft["run_id"]
        assert call(first, "claim", scope, run_id=rid)["status"] == "dispatch"
        engine = create_engine(runtime_url())
        with engine.begin() as conn:
            record_result(conn, Scope(**scope).session(), rid, "applied", "channel-ack")
        engine.dispose()
    with client() as second:
        view = call(second, "status", scope, run_id=rid)
        assert view["receipt"] == "channel-ack"
        assert call(second, "claim", scope, run_id=rid)["status"] == "applied"
        assert len(events) == 2
        assert "channel-ack" in str(events[-1])


def test_repeated_external_tool_is_never_dispatched(scenario):
    client, scope, events = scenario
    with client() as c:
        rid = call(c, "chat", scope, message="DRAFT_REQUEST REPEAT_TOOL")["run_id"]
        assert call(c, "claim", scope, run_id=rid)["status"] == "dispatch"
        assert (
            call(
                c, "settle", scope, run_id=rid, outcome="applied", receipt="only-send"
            )["status"]
            == "applied"
        )
        assert call(c, "status", scope, run_id=rid)["receipt"] == "only-send"
        assert call(c, "claim", scope, run_id=rid)["status"] == "applied"
        assert len(events) == 2


def test_agent_configuration_followup_and_private_scope(scenario):
    client, scope, events = scenario
    with client() as c:
        first = call(
            c, "chat", scope, message="DRAFT_REQUEST", agent_prompt="SALES-ONE"
        )
        rid = first["run_id"]
        for identity in [
            {"user_id": "other-member"},
            {"agent_id": "77"},
            {"conversation_id": "99"},
        ]:
            assert (
                c.post(
                    "/pilot/status", json=scope | identity | {"run_id": rid}
                ).status_code
                == 404
            )
        others = scope | {"agent_id": "77"}
        assert (
            call(c, "chat", others, message="What time?", agent_prompt="OPS-TWO")[
                "status"
            ]
            == "answered"
        )
        assert "OPS-TWO" in str(events[-1]) and "SALES-ONE" not in str(events[-1])
        assert (
            call(c, "chat", scope, message="Another request", agent_prompt="SALES-NEW")[
                "run_id"
            ]
            == rid
        )
        assert call(c, "reject", scope, run_id=rid)["status"] == "rejected"
        assert "SALES-ONE" in str(events[-1]) and "SALES-NEW" not in str(events[-1])
        assert (
            call(c, "chat", scope, message="What happened?", agent_prompt="SALES-NEW")[
                "status"
            ]
            == "answered"
        )
        assert "SALES-NEW" in str(events[-1]) and "rejected" in str(events[-1])


def test_recent_work_reopens_only_for_its_owner(scenario):
    client, scope, _ = scenario
    with client() as c:
        first = call(c, "chat", scope, message="First request")
        second = call(c, "chat", scope, message="Second request")
        recent = call(c, "status", scope)["recent_runs"]
        assert [(r["run_id"], r["request"], r["status"]) for r in recent] == [
            (second["run_id"], "Second request", "answered"),
            (first["run_id"], "First request", "answered"),
        ]
        assert call(c, "status", scope, run_id=first["run_id"])["text"] == first["text"]
        assert (
            call(c, "status", scope | {"user_id": "another-user"})["recent_runs"] == []
        )


def test_read_only_channel_is_never_offered_a_write_tool(scenario):
    client, scope, _ = scenario
    with client() as c:
        result = call(c, "chat", scope, message="EXPECT_READ_ONLY", can_propose=False)
        assert result["status"] == "answered"
        assert call(c, "claim", scope, run_id=result["run_id"])["status"] == "answered"
