"""Workspace-run facade and recovery over Agno's durable queue."""

import asyncio
import json
import logging
from collections import defaultdict
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from fastapi import Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import func, select, update
from sqlalchemy.exc import SQLAlchemyError

from workspace_actions import (
    advance_write,
    completed_writes,
    dispatch_authorized,
    parent_authorizes,
)
from workspace_delivery import refresh_delivery
from workspace_integrity import answer_digest
from workspace_memory import MAX_PREFERENCE_LENGTH, change_preference, read_memory
from workspace_storage import (
    scope_filters,
    start_turn,
    unfinished_turns,
    workspace_steps,
    workspace_threads,
    workspace_turns,
)
from workspace_tools import MCP_WRITE_TOOLS, TOOL_RESULT_BYTES

log = logging.getLogger("chatwork.agentos")
WORKSPACE_AGENT = "chatwork-assistant"
Id = Annotated[str, Field(pattern=r"^[0-9]{1,24}$")]


class WorkspaceScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workspace_id: Id
    user_id: str = Field(min_length=1, max_length=128)
    agent_id: Id | None = None

    def owner_scope(self):
        return {"workspace_id": self.workspace_id, "user_id": self.user_id}


class WorkspaceHistory(WorkspaceScope):
    thread_id: UUID


class WorkspaceHistoryView(WorkspaceHistory):
    source_turn_id: UUID | None = None


class WorkspaceMemoryItem(WorkspaceScope):
    memory_id: UUID


class WorkspaceMemoryEdit(WorkspaceMemoryItem):
    value: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=MAX_PREFERENCE_LENGTH
        ),
    ]


OperationName = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{0,127}$")]


class WorkspaceChat(WorkspaceHistory):
    agent_id: Id
    execution_mode: Literal["safe", "full"] = "safe"
    mcp_operations: list[OperationName] = Field(default_factory=list, max_length=4096)
    mcp_write_operations: list[OperationName] = Field(
        default_factory=list, max_length=4096
    )
    mcp_groups: list[
        Annotated[
            str,
            StringConstraints(pattern=r"^(read|crm|settings|send|api_[a-z0-9_-]+)$"),
        ]
    ] = Field(default_factory=lambda: ["read", "crm", "settings"], max_length=256)
    agent_name: str = Field("", max_length=256)
    request_id: UUID
    message: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)
    ]
    model_id: str = Field(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9._:-]+$")
    agent_prompt: str = Field("", max_length=10000)
    introduction: str = Field("", max_length=1000)
    workspace_timezone: str = Field("UTC", max_length=100)

    def agent_scope(self):
        return self.owner_scope() | {"agent_id": self.agent_id}


class WorkspaceWrite(WorkspaceHistory):
    turn_id: UUID
    step_id: UUID


class WorkspaceWriteSettlement(WorkspaceWrite):
    status: Literal["succeeded", "queued", "failed", "unknown"]
    result: object | None = None


class WorkspaceRuntime:
    def __init__(self, *, engine, db, workspace_ids):
        self.engine = engine
        self.db = db
        self.workspace_ids = workspace_ids

    def record_model_call(self, turn_id):
        with self.engine.begin() as conn:
            count = workspace_turns.c.config["model_calls"].as_integer()
            conn.execute(
                update(workspace_turns)
                .where(workspace_turns.c.id == turn_id)
                .values(
                    config=workspace_turns.c.config.concat(
                        func.jsonb_build_object(
                            "model_calls", func.coalesce(count, 0) + 1
                        )
                    )
                )
            )

    def check(self, data):
        if data.workspace_id not in self.workspace_ids:
            raise HTTPException(403, "Workspace assistant disabled")

    @staticmethod
    def step_status(step, turn_state):
        if step.status == "running" and turn_state not in {"thinking", "continuing"}:
            return "failed" if step.tool == "messages_create" else "unknown"
        if step.status == "executing":
            claimed_at = (step.result or {}).get("claimedAt")
            if not claimed_at or datetime.fromisoformat(claimed_at) <= datetime.now(
                UTC
            ) - timedelta(minutes=2):
                return "unknown"
        return step.status

    @staticmethod
    def turn_view(row, steps=()):
        cfg = row["config"]
        write_tools = MCP_WRITE_TOOLS | set(cfg.get("mcp_write_operations", []))
        state = row["state"]
        if state == "continuing":
            state = "thinking"
        if state == "waiting":
            active = next(
                (step for step in steps if step.id == cfg.get("active_write")), None
            )
            automatic = active and (
                cfg.get("execution_mode") == "full"
                or (active.result or {}).get("parentStepId")
            )
            state = (
                "thinking"
                if active
                and (
                    active.status == "succeeded"
                    or (
                        automatic
                        and WorkspaceRuntime.step_status(active, "waiting")
                        in {"executing", "pending"}
                    )
                )
                else "answered"
            )
        return {
            "id": row["id"],
            "request": row["request"],
            **(
                {"model_calls": row["config"]["model_calls"]}
                if "model_calls" in row["config"]
                else {}
            ),
            "status": state,
            "execution_mode": cfg.get("execution_mode", "safe"),
            "text": ""
            if any(
                step.tool in {"messages_create", "get_message_delivery"}
                for step in steps
            )
            else row["text"],
            "agentos_run_id": row["native_id"],
            **(
                {"memory_status": row["config"]["memory_status"]}
                if "memory_status" in row["config"]
                else {}
            ),
            "agent_id": row["config"].get("scope", {}).get("agent_id"),
            "agent_name": row["config"].get("agent_name"),
            "model_id": row["config"].get("model_id"),
            "steps": [
                {
                    **({"id": step.id} if step.tool in write_tools else {}),
                    "tool": step.tool,
                    "status": WorkspaceRuntime.step_status(step, row["state"]),
                    "result": step.result,
                }
                for step in steps
            ],
        }

    def history_view(self, rows):
        if not rows:
            return {"turns": []}
        steps = defaultdict(list)
        with self.engine.connect() as conn:
            for step in conn.execute(
                select(
                    workspace_steps.c.turn_id,
                    workspace_steps.c.id,
                    workspace_steps.c.tool,
                    workspace_steps.c.status,
                    workspace_steps.c.result,
                )
                .where(workspace_steps.c.turn_id.in_([row["id"] for row in rows]))
                .order_by(workspace_steps.c.created, workspace_steps.c.id)
            ):
                steps[step.turn_id].append(step)
        return {"turns": [self.turn_view(row, steps[row["id"]]) for row in rows]}

    def save(self, row, **values):
        turn_id = row["id"]
        with self.engine.begin() as conn:
            updated = (
                conn.execute(
                    update(workspace_turns)
                    .where(
                        workspace_turns.c.id == turn_id,
                        workspace_turns.c.state == row["state"],
                        workspace_turns.c.native_id.is_not_distinct_from(
                            row["native_id"]
                        ),
                        workspace_turns.c.config["generation"]
                        .as_string()
                        .is_not_distinct_from(row["config"].get("generation")),
                    )
                    .values(**values)
                    .returning(workspace_turns)
                )
                .mappings()
                .first()
            )
            if updated is not None:
                return updated
            return (
                conn.execute(
                    select(workspace_turns).where(workspace_turns.c.id == turn_id)
                )
                .mappings()
                .one()
            )

    async def enqueue(self, api, row):
        cfg = row["config"]
        if row["native_id"] or row["state"] not in {"thinking", "continuing"}:
            return row
        if cfg["scope"]["workspace_id"] not in self.workspace_ids:
            return self.save(row, state="failed", text="agent_run_failed")
        owner = {key: cfg["scope"][key] for key in ("workspace_id", "user_id")}
        with self.engine.connect() as conn:
            entries, revision = read_memory(conn, owner)
            writes = (
                completed_writes(
                    conn,
                    row["id"],
                    MCP_WRITE_TOOLS | set(cfg.get("mcp_write_operations", [])),
                )
                if cfg.get("generation")
                else []
            )
        request = json.dumps(
            {
                "member_request": row["request"],
                **({"completed_actions": writes} if writes else {}),
                "previous_turns": cfg["previous_turns"]
                if cfg.get("memory_revision", 0) == revision
                else [],
                "member_preferences": [entry["value"] for entry in entries],
                "workspace_timezone": cfg["workspace_timezone"],
                "request_time": cfg["request_time"],
            },
            ensure_ascii=False,
        )
        cfg = {
            key: value
            for key, value in cfg.items()
            if key
            not in {
                "previous_turns",
                "workspace_timezone",
                "request_time",
                "agent_name",
            }
        }
        response = await api.post(
            f"/agents/{WORKSPACE_AGENT}/runs",
            data={
                "session_id": row["id"],
                "user_id": cfg["scope"]["user_id"],
                "message": request,
                "stream": "false",
                "background": "true",
                "factory_input": json.dumps(cfg | {"turn_id": row["id"]}),
            },
            headers={"Idempotency-Key": cfg.get("generation") or row["id"]},
        )
        if response.status_code in (400, 404, 422):
            return self.save(row, state="failed", text="agent_run_failed")
        response.raise_for_status()
        return self.save(row, native_id=response.json()["run_id"])

    async def requeue_interrupted(self, api, row):
        """Grant at most one read-only replay for documented native interruption."""
        with self.engine.begin() as conn:
            state = conn.scalar(
                select(workspace_turns.c.state)
                .where(
                    workspace_turns.c.id == row["id"],
                    workspace_turns.c.native_id == row["native_id"],
                )
                .with_for_update(skip_locked=True)
            )
            if state not in {"thinking", "continuing"}:
                return
            ticket = await asyncio.to_thread(self.db.get_job, row["native_id"], True)
            if (
                not ticket
                or ticket["status"] != "failed"
                or ticket["max_attempts"] != 1
            ):
                return
            response = await api.post(f"/queue/jobs/{row['native_id']}/requeue")
            # The native lock grace protects against replay while a worker is
            # still alive. Keep the turn pending and let recovery check again.
            if response.status_code != 409:
                response.raise_for_status()

    @staticmethod
    def interrupted(ticket):
        error = ticket.get("error") or ""
        return (
            ticket["status"] == "failed"
            and ticket["max_attempts"] == 1
            and (
                error == "interrupted by worker shutdown"
                or error.startswith("Worker lost and attempt budget exhausted;")
            )
        )

    async def advance(self, row):
        row, callback = advance_write(self.engine, row)
        if callback:
            await dispatch_authorized(
                self.private, self.builder_url, self.secret, callback
            )
        return row

    async def refresh(self, api, row):
        if row["state"] == "waiting":
            if row["config"]["scope"]["workspace_id"] not in self.workspace_ids:
                return self.save(row, state="failed", text="agent_run_failed")
            return await self.advance(row)
        if row["state"] not in {"thinking", "continuing"}:
            return row
        if row["config"]["scope"]["workspace_id"] not in self.workspace_ids:
            return self.save(row, state="failed", text="agent_run_failed")
        row = await self.enqueue(api, row)
        if row["state"] not in {"thinking", "continuing"} or not row["native_id"]:
            return row
        ticket = await asyncio.to_thread(self.db.get_job, row["native_id"], True)
        if ticket is None:
            started_at = row["config"].get("generation_started_at")
            started = (
                datetime.fromisoformat(started_at) if started_at else row["created"]
            )
            if datetime.now(UTC) - started >= timedelta(minutes=10):
                return self.save(row, state="failed", text="agent_run_failed")
            return row
        if ticket["status"] in {"queued", "running"}:
            return row
        if self.interrupted(ticket):
            await self.requeue_interrupted(api, row)
            return row
        if ticket["status"] != "completed":
            return self.save(row, state="failed", text="agent_run_failed")
        # Tool admission writes active_write after native acceptance. Reload the turn
        # before deciding whether this native completion is a preview or a final reply.
        with self.engine.connect() as conn:
            latest = (
                conn.execute(
                    select(workspace_turns).where(workspace_turns.c.id == row["id"])
                )
                .mappings()
                .one()
            )
        if latest["native_id"] != row["native_id"] or latest["state"] != row["state"]:
            return latest
        if latest["config"].get("active_write"):
            return await self.advance(latest)
        response = await api.get(
            f"/agents/{WORKSPACE_AGENT}/runs/{row['native_id']}",
            params={
                "session_id": row["id"],
                "user_id": row["config"]["scope"]["user_id"],
            },
        )
        if response.status_code == 404:
            return self.save(row, state="failed", text="agent_run_failed")
        response.raise_for_status()
        result = response.json()
        if str(result.get("status", "")).lower() == "completed" and isinstance(
            result.get("content"), str
        ):
            cfg = latest["config"]
            reviewed = cfg.get("reviewed_answer") == answer_digest(
                result["content"], cfg.get("generation", 0)
            )
            answer = result["content"][:16000] if reviewed else ""
            return self.save(row, state="answered", text=answer)
        return self.save(row, state="failed", text="agent_run_failed")

    async def progress(self, api, row, *, enqueue_only=False):
        try:
            return await (
                self.enqueue(api, row) if enqueue_only else self.refresh(api, row)
            )
        except (httpx.HTTPError, ValueError, KeyError) as exc:
            # Retry native acceptance using the same durable idempotency key.
            log.warning(
                "Workspace run %s unavailable (%s)", row["id"], type(exc).__name__
            )
            return row

    async def recover(self, api, private=None, builder_url=None, secret=None):
        while True:
            try:
                with self.engine.connect() as conn:
                    rows = unfinished_turns(conn)
                for row in rows:
                    await self.progress(api, row)
                if private is not None and builder_url:
                    await refresh_delivery(
                        self.engine, private, builder_url, secret, self.workspace_ids
                    )
            except SQLAlchemyError as exc:
                # The connection can be unavailable during a database restart.
                log.warning(
                    "Workspace recovery temporarily unavailable (%s)",
                    type(exc).__name__,
                )
            await asyncio.sleep(2)

    @staticmethod
    def lock_write(conn, data, expected_status):
        row = (
            conn.execute(
                select(
                    workspace_steps, workspace_turns.c.config, workspace_turns.c.state
                )
                .join(
                    workspace_turns, workspace_turns.c.id == workspace_steps.c.turn_id
                )
                .join(
                    workspace_threads,
                    workspace_threads.c.id == workspace_turns.c.thread_id,
                )
                .where(
                    workspace_steps.c.id == str(data.step_id),
                    workspace_turns.c.id == str(data.turn_id),
                    workspace_threads.c.id == str(data.thread_id),
                    *scope_filters(workspace_threads, data.owner_scope()),
                )
                .with_for_update(of=workspace_steps)
            )
            .mappings()
            .first()
        )
        if row is None or row["tool"] not in (
            MCP_WRITE_TOOLS | set(row["config"].get("mcp_write_operations", []))
        ):
            raise HTTPException(404, "Unknown workspace change")
        if row["status"] != expected_status:
            raise HTTPException(
                409, "Workspace change is no longer in the expected state"
            )
        return row

    def register(self, app, authenticate):
        @app.post("/workspace/list", dependencies=[Depends(authenticate)])
        def list_threads(data: WorkspaceScope):
            self.check(data)
            with self.engine.connect() as conn:
                rows = conn.execute(
                    select(workspace_threads.c.id, workspace_threads.c.title)
                    .where(*scope_filters(workspace_threads, data.owner_scope()))
                    .order_by(workspace_threads.c.changed.desc())
                    .limit(50)
                ).mappings()
                return {"threads": [dict(row) for row in rows]}

        @app.post("/workspace/memory", dependencies=[Depends(authenticate)])
        def memory(data: WorkspaceScope):
            self.check(data)
            with self.engine.connect() as conn:
                entries, _ = read_memory(conn, data.owner_scope())
                return {"memories": entries}

        @app.post("/workspace/edit-memory", dependencies=[Depends(authenticate)])
        def edit_memory(data: WorkspaceMemoryEdit):
            self.check(data)
            with self.engine.begin() as conn:
                return {
                    "memories": change_preference(
                        conn, data.owner_scope(), str(data.memory_id), data.value
                    )
                }

        @app.post("/workspace/forget-memory", dependencies=[Depends(authenticate)])
        def forget_memory(data: WorkspaceMemoryItem):
            self.check(data)
            with self.engine.begin() as conn:
                return {
                    "memories": change_preference(
                        conn, data.owner_scope(), str(data.memory_id)
                    )
                }

        @app.post("/workspace/history", dependencies=[Depends(authenticate)])
        async def history(data: WorkspaceHistoryView):
            self.check(data)
            with self.engine.connect() as conn:
                scoped = (
                    select(workspace_turns)
                    .join(workspace_threads)
                    .where(
                        workspace_threads.c.id == str(data.thread_id),
                        *scope_filters(workspace_threads, data.owner_scope()),
                    )
                )
                rows = list(
                    conn.execute(
                        scoped.order_by(workspace_turns.c.created.desc()).limit(50)
                    ).mappings()
                )
                # A preference can cite a turn older than the history window.
                if data.source_turn_id and not any(
                    row["id"] == str(data.source_turn_id) for row in rows
                ):
                    source = (
                        conn.execute(
                            scoped.where(
                                workspace_turns.c.id == str(data.source_turn_id)
                            )
                        )
                        .mappings()
                        .first()
                    )
                    if source:
                        rows.append(source)
            refreshed = [
                await self.progress(app.state.api, row) for row in reversed(rows)
            ]
            return self.history_view(refreshed)

        @app.post("/workspace/cancel-write", dependencies=[Depends(authenticate)])
        def cancel_write(data: WorkspaceWrite):
            self.check(data)
            with self.engine.begin() as conn:
                row = self.lock_write(conn, data, "pending")
                conn.execute(
                    update(workspace_steps)
                    .where(workspace_steps.c.id == row["id"])
                    .values(status="canceled")
                )
            return {}

        def claim(data, automatic):
            self.check(data)
            with self.engine.begin() as conn:
                row = self.lock_write(conn, data, "pending")
                proposal = row["result"]
                expected_tag = parent_authorizes(conn, row)
                if automatic and (
                    row["state"] != "waiting"
                    or row["config"].get("active_write") != row["id"]
                    or (
                        row["config"].get("execution_mode", "safe") != "full"
                        and not expected_tag
                    )
                    or (proposal.get("parentStepId") and not expected_tag)
                ):
                    raise HTTPException(403, "This change requires member approval")
                conn.execute(
                    update(workspace_steps)
                    .where(workspace_steps.c.id == row["id"])
                    .values(
                        status="executing",
                        result=proposal
                        | {"claimedAt": datetime.now(UTC).isoformat()}
                        | (
                            {
                                "nextCheckAt": (
                                    datetime.now(UTC) + timedelta(seconds=60)
                                ).isoformat()
                            }
                            if row["tool"] == "messages_create"
                            else {}
                        ),
                    )
                )
                return {
                    "tool": row["tool"],
                    "arguments": proposal["proposed"],
                    **(
                        {
                            "expected_tag": {
                                "id": expected_tag["id"],
                                "name": expected_tag["name"],
                            }
                        }
                        if expected_tag
                        else {}
                    ),
                    **(
                        {
                            "current_state_unavailable": proposal[
                                "currentStateUnavailable"
                            ]
                        }
                        if "currentStateUnavailable" in proposal
                        else {}
                    ),
                    "agent_id": row["config"]["scope"]["agent_id"],
                    **(
                        {"current_state": proposal["currentState"]}
                        if "currentState" in proposal
                        else {}
                    ),
                }

        @app.post("/workspace/claim-write", dependencies=[Depends(authenticate)])
        def claim_write(data: WorkspaceWrite):
            return claim(data, False)

        @app.post(
            "/workspace/claim-authorized-write", dependencies=[Depends(authenticate)]
        )
        def claim_authorized(data: WorkspaceWrite):
            return claim(data, True)

        @app.post("/workspace/settle-write", dependencies=[Depends(authenticate)])
        def settle_write(data: WorkspaceWriteSettlement):
            self.check(data)
            if len(json.dumps(data.result).encode()) > TOOL_RESULT_BYTES:
                raise HTTPException(422, "Workspace outcome exceeds its size limit")
            with self.engine.begin() as conn:
                row = self.lock_write(conn, data, "executing")
                if row["tool"] == "messages_create" and data.status == "succeeded":
                    raise HTTPException(
                        409, "A send requires independent channel acknowledgement"
                    )
                if row["tool"] != "messages_create" and data.status == "queued":
                    raise HTTPException(
                        422, "Only message delivery can wait for a channel"
                    )
                conn.execute(
                    update(workspace_steps)
                    .where(workspace_steps.c.id == row["id"])
                    .values(
                        status=data.status,
                        result=row["result"]
                        | {"outcome": data.result}
                        | (
                            {"nextCheckAt": datetime.now(UTC).isoformat()}
                            if row["tool"] == "messages_create"
                            else {}
                        ),
                    )
                )
            return {}

        @app.post("/workspace/chat", dependencies=[Depends(authenticate)])
        async def chat(data: WorkspaceChat):
            self.check(data)
            try:
                timezone = ZoneInfo(data.workspace_timezone)
            except (ZoneInfoNotFoundError, ValueError):
                timezone = ZoneInfo("UTC")
            with self.engine.begin() as conn:
                row = start_turn(
                    conn,
                    data.owner_scope(),
                    str(data.thread_id),
                    str(data.request_id),
                    data.message,
                    {
                        "scope": data.agent_scope(),
                        "model_id": data.model_id,
                        "mcp_groups": data.mcp_groups,
                        "model_calls": 0,
                        "mcp_operations": data.mcp_operations,
                        "mcp_write_operations": data.mcp_write_operations,
                        "execution_mode": data.execution_mode,
                        "agent_name": data.agent_name,
                        "agent_prompt": data.agent_prompt,
                        "introduction": data.introduction,
                        "workspace_timezone": timezone.key,
                        "request_time": datetime.now(timezone).isoformat(),
                    },
                )
            row = await self.progress(app.state.api, row, enqueue_only=True)
            return {"turns": [self.turn_view(row)]}


async def stop_recovery(task):
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task
