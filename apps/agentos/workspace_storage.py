"""Durable workspace chat and turn scope, separate from the Inbox pilot."""

from collections import defaultdict
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Index,
    String,
    Table,
    Text,
    UniqueConstraint,
    func,
    select,
)
from sqlalchemy.dialects.postgresql import JSONB, insert
from storage import metadata

workspace_threads = Table(
    "chatwork_workspace_thread",
    metadata,
    Column("id", String, primary_key=True),
    Column("workspace_id", String, nullable=False),
    Column("user_id", String, nullable=False),
    Column("title", Text, nullable=False),
    Column(
        "changed", DateTime(timezone=True), nullable=False, server_default=func.now()
    ),
)
Index(
    "workspace_thread_history",
    workspace_threads.c.workspace_id,
    workspace_threads.c.user_id,
    workspace_threads.c.changed.desc(),
)

workspace_turns = Table(
    "chatwork_workspace_turn",
    metadata,
    Column("id", String, primary_key=True),
    Column(
        "thread_id",
        ForeignKey(workspace_threads.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column("request_id", String, nullable=False),
    Column("request", Text, nullable=False),
    Column("config", JSONB, nullable=False),
    Column(
        "created", DateTime(timezone=True), nullable=False, server_default=func.now()
    ),
    Column("state", String, nullable=False, server_default="thinking"),
    Column("text", Text, nullable=False, server_default=""),
    Column("native_id", String),
    UniqueConstraint("thread_id", "request_id"),
)
Index(
    "workspace_turn_history",
    workspace_turns.c.thread_id,
    workspace_turns.c.created.desc(),
)
Index(
    "workspace_turn_open",
    workspace_turns.c.thread_id,
    unique=True,
    postgresql_where=workspace_turns.c.state == "thinking",
)


workspace_steps = Table(
    "chatwork_workspace_step",
    metadata,
    Column("id", String, primary_key=True),
    Column(
        "turn_id",
        ForeignKey(workspace_turns.c.id, ondelete="CASCADE"),
        nullable=False,
        index=True,
    ),
    Column("tool", String, nullable=False),
    Column("fingerprint", String, nullable=False),
    Column("status", String, nullable=False),
    Column(
        "created", DateTime(timezone=True), nullable=False, server_default=func.now()
    ),
    Column("result", JSONB),
)


def scope_filters(table, scope):
    return [table.c[key] == value for key, value in scope.items()]


def start_turn(conn, scope, thread_id, request_id, request, config):
    conn.execute(
        insert(workspace_threads)
        .values(id=thread_id, **scope, title=" ".join(request.split())[:96])
        .on_conflict_do_nothing()
    )
    thread = conn.scalar(
        select(workspace_threads.c.id)
        .where(
            workspace_threads.c.id == thread_id,
            *scope_filters(workspace_threads, scope),
        )
        .with_for_update()
    )
    if thread is None:
        raise HTTPException(404, "Unknown workspace thread")
    existing = (
        conn.execute(
            select(workspace_turns).where(
                workspace_turns.c.thread_id == thread_id,
                workspace_turns.c.request_id == request_id,
            )
        )
        .mappings()
        .first()
    )
    if existing is not None:
        if existing["request"] != request:
            raise HTTPException(409, "Request ID already used")
        return existing
    latest = conn.execute(
        select(
            workspace_turns.c.id,
            workspace_turns.c.request,
            workspace_turns.c.text,
            workspace_turns.c.state,
        )
        .where(workspace_turns.c.thread_id == thread_id)
        .order_by(workspace_turns.c.created.desc())
        .limit(4)
    ).all()
    if latest and latest[0].state == "thinking":
        raise HTTPException(409, "A request is already running")
    answered = [old for old in reversed(latest) if old.state == "answered"]
    inbound_ranges = defaultdict(list)
    if answered:
        for step in conn.execute(
            select(workspace_steps.c.turn_id, workspace_steps.c.result)
            .where(
                workspace_steps.c.turn_id.in_([old.id for old in answered]),
                workspace_steps.c.tool == "count_inbound_contacts",
                workspace_steps.c.status == "succeeded",
            )
            .order_by(workspace_steps.c.created, workspace_steps.c.id)
        ):
            if isinstance(step.result, dict) and all(
                isinstance(step.result.get(key), str)
                for key in ("from", "to", "timezone")
            ):
                inbound_ranges[step.turn_id].append(
                    {key: step.result[key] for key in ("from", "to", "timezone")}
                )
    config |= {
        "previous_turns": [
            {
                "request": old.request,
                "answer": old.text[:3000],
                "inbound_ranges": inbound_ranges[old.id],
            }
            for old in answered
        ],
    }
    conn.execute(
        workspace_threads.update()
        .where(workspace_threads.c.id == thread_id)
        .values(changed=func.now())
    )
    return (
        conn.execute(
            workspace_turns.insert()
            .values(
                id=str(uuid4()),
                thread_id=thread_id,
                request_id=request_id,
                request=request,
                config=config,
            )
            .returning(workspace_turns)
        )
        .mappings()
        .one()
    )


def unfinished_turns(conn):
    # A small index backs one active job per thread and the recovery scan.
    return list(
        conn.execute(
            select(workspace_turns)
            .where(workspace_turns.c.state == "thinking")
            .order_by(workspace_turns.c.created)
            .limit(20)
        ).mappings()
    )
