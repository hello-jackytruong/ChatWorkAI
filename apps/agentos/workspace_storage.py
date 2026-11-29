"""Durable workspace chat and turn scope, separate from the Inbox pilot."""

from collections import defaultdict
from datetime import UTC, datetime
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
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, insert

from storage import metadata
from workspace_integrity import source_refs
from workspace_memory import explicit_preference, read_memory, save_preference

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


# Match the recovery predicate even when the driver uses a generic query plan.
recoverable_state = text("state IN ('thinking', 'continuing', 'waiting')")
workspace_recovery_index = Index(
    "workspace_turn_recovery",
    workspace_turns.c.created,
    postgresql_where=recoverable_state,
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


def delivery_reference(step):
    result = step.result or {}
    command = (result.get("proposed") or {}).get("clientId")
    target = result.get("currentState") or {}
    outcome = result.get("outcome") or {}
    status = step.status
    receipt = None
    if isinstance(outcome, dict) and command and outcome.get("commandId") == command:
        receipt = outcome.get("receipt")
    else:
        outcome = {}
    if status == "succeeded" and not receipt:
        status = "unknown"
    return {
        "operationId": step.id,
        "turnId": step.turn_id,
        "status": status,
        "commandId": command,
        "recipient": {
            key: target[key]
            for key in (
                "conversationId",
                "contactId",
                "contactInboxId",
                "channel",
                "inboxId",
                "name",
                "inboxName",
            )
            if key in target
        },
        **({"messageId": outcome["messageId"]} if outcome.get("messageId") else {}),
        **({"receipt": receipt} if receipt and status == "succeeded" else {}),
    }


def latest_delivery(conn, turn_id, scope, operation_id=None):
    thread_id = conn.scalar(
        select(workspace_turns.c.thread_id)
        .join(workspace_threads)
        .where(
            workspace_turns.c.id == turn_id,
            workspace_threads.c.workspace_id == scope["workspace_id"],
            workspace_threads.c.user_id == scope["user_id"],
        )
    )
    if not thread_id:
        return None
    query = (
        select(workspace_steps)
        .join(workspace_turns)
        .where(
            workspace_turns.c.thread_id == thread_id,
            workspace_steps.c.tool == "messages_create",
        )
    )
    if operation_id:
        query = query.where(workspace_steps.c.id == operation_id)
    step = conn.execute(
        query.order_by(
            workspace_turns.c.created.desc(), workspace_steps.c.created.desc()
        ).limit(1)
    ).first()
    return delivery_reference(step) if step else None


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
            workspace_turns.c.config["memory_revision"]
            .as_integer()
            .label("memory_revision"),
        )
        .where(workspace_turns.c.thread_id == thread_id)
        .order_by(workspace_turns.c.created.desc())
        .limit(4)
    ).all()
    if latest and latest[0].state in {"thinking", "continuing"}:
        raise HTTPException(409, "A request is already running")
    turn_id = str(uuid4())
    preference = explicit_preference(request)
    if preference is not None:
        config["memory_status"] = save_preference(
            conn, scope, preference, thread_id, turn_id
        )
    _, revision = read_memory(conn, scope)
    config["memory_revision"] = revision
    answered = [
        old
        for old in reversed(latest)
        if old.state == "answered"
        and (old.memory_revision or 0) == revision
        and explicit_preference(old.request) is None
    ]
    delivery_refs = {}
    inbound_ranges = defaultdict(list)
    references = defaultdict(list)
    if answered:
        for step in conn.execute(
            select(
                workspace_steps.c.turn_id,
                workspace_steps.c.id,
                workspace_steps.c.status,
                workspace_steps.c.tool,
                workspace_steps.c.result,
            )
            .where(
                workspace_steps.c.turn_id.in_([old.id for old in answered]),
                (workspace_steps.c.status == "succeeded")
                | (workspace_steps.c.tool == "messages_create"),
            )
            .order_by(workspace_steps.c.created, workspace_steps.c.id)
        ):
            if step.tool == "messages_create":
                delivery_refs[step.turn_id] = delivery_reference(step)
                continue
            references[step.turn_id].extend(source_refs(step.result))
            if (
                step.tool == "count_inbound_contacts"
                and isinstance(step.result, dict)
                and all(
                    isinstance(step.result.get(key), str)
                    for key in ("from", "to", "timezone")
                )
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
                **(
                    {"delivery": delivery_refs[old.id]}
                    if old.id in delivery_refs
                    else {}
                ),
                **(
                    {"source_refs": references[old.id][:30]}
                    if references[old.id]
                    else {}
                ),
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
                id=turn_id,
                state="answered" if preference is not None else "thinking",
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
    step = workspace_steps
    cfg = workspace_turns.c.config
    # Manual approvals and pending receipts have no background work until a
    # decision or acknowledgement arrives. Exclude them before limiting the scan.
    ready = (
        select(step.c.id)
        .where(
            step.c.id == cfg["active_write"].as_string(),
            step.c.turn_id == workspace_turns.c.id,
            step.c.status.in_(("failed", "succeeded", "canceled"))
            | ((step.c.status == "unknown") & (step.c.tool != "messages_create"))
            | (
                (step.c.status == "pending")
                & (
                    (cfg["execution_mode"].as_string() == "full")
                    | step.c.result["parentStepId"].as_string().is_not(None)
                )
                & (
                    func.coalesce(step.c.result["dispatchAfter"].as_string(), "")
                    <= datetime.now(UTC).isoformat()
                )
            ),
        )
        .exists()
    )
    return list(
        conn.execute(
            select(workspace_turns)
            .where(
                recoverable_state,
                workspace_turns.c.state.in_(("thinking", "continuing"))
                | ((workspace_turns.c.state == "waiting") & ready),
            )
            .order_by(workspace_turns.c.created)
            .limit(20)
        ).mappings()
    )
