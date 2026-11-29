"""The ChatWork approval receipt, independent of a model run's narrative."""

from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import (
    Column,
    DateTime,
    Index,
    MetaData,
    String,
    Table,
    Text,
    func,
    select,
    text,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB, insert

metadata = MetaData()
jobs = Table(
    "chatwork_pilot_job",
    metadata,
    Column("id", String, primary_key=True),
    Column("session", String, nullable=False),
    Column(
        "created", DateTime(timezone=True), nullable=False, server_default=func.now()
    ),
    Column(
        "changed", DateTime(timezone=True), nullable=False, server_default=func.now()
    ),
    Column("state", String, nullable=False),
    Column("text", Text, nullable=False),
    Column("draft", Text),
    Column("receipt", String),
    Column("native_id", String),
    Column("execution", JSONB),
    Column("config", JSONB, nullable=False),
    Column("continuation", String, nullable=False, server_default="none"),
    Column("continue_started", DateTime(timezone=True)),
)
Index("pilot_latest", jobs.c.session, jobs.c.created.desc())
Index(
    "pilot_one_open_job",
    jobs.c.session,
    unique=True,
    postgresql_where=jobs.c.state.in_(("thinking", "pending", "dispatching")),
)


def public(row, *, dispatch=False):
    if row is None:
        return {"run_id": None, "status": "empty", "text": ""}
    state = row["state"]
    return {
        "run_id": row["id"],
        "agentos_run_id": row["native_id"],
        "status": "dispatch" if dispatch else state,
        "text": row["text"],
        "draft": row["draft"],
        "receipt": row["receipt"],
        "source_ids": row["config"].get("source_ids", []),
    }


def find(conn, session, run=None, *, lock=False):
    q = select(jobs).where(jobs.c.session == session)
    if run:
        q = q.where(jobs.c.id == run)
    q = q.order_by(jobs.c.created.desc()).limit(1)
    row = conn.execute(q.with_for_update() if lock else q).mappings().first()
    if run and not row:
        raise HTTPException(404, "Unknown work item")
    return row


def update_job(conn, job_id, **values):
    return (
        conn.execute(
            update(jobs)
            .where(jobs.c.id == job_id)
            .values(changed=func.now(), **values)
            .returning(jobs)
        )
        .mappings()
        .one()
    )


def expire_dispatch(conn, session):
    # Only reconciliation can settle this run. Release the chat for a new request.
    conn.execute(
        update(jobs)
        .where(
            jobs.c.session == session,
            jobs.c.state == "dispatching",
            jobs.c.changed < func.now() - text("interval '90 seconds'"),
        )
        .values(changed=func.now(), state="unknown", text="unknown")
    )


def start(conn, session, config):
    job_id = str(uuid4())
    inserted = (
        conn.execute(
            insert(jobs)
            .values(
                id=job_id,
                session=session,
                config=config,
                state="thinking",
                text="processing",
            )
            .on_conflict_do_nothing()
            .returning(jobs)
        )
        .mappings()
        .first()
    )
    if inserted:
        return inserted, True
    return find(conn, session), False


def record_result(conn, session, job_id, outcome, receipt):
    row = find(conn, session, job_id, lock=True)
    if row["state"] == outcome and row["receipt"] == receipt:
        return row
    allowed = {
        "dispatching": {"queued", "applied", "unknown", "failed"},
        "queued": {"applied", "failed", "unknown"},
        "unknown": {"queued", "applied", "failed"},
    }
    if outcome not in allowed.get(row["state"], set()):
        raise HTTPException(409, "Conflicting operation outcome")
    return update_job(conn, job_id, state=outcome, text=outcome, receipt=receipt)
