"""Explicit member preferences shared by the member's private workspace threads."""

import re
from datetime import UTC, datetime
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import Column, Integer, String, Table, select
from sqlalchemy.dialects.postgresql import JSONB, insert
from storage import metadata

MAX_PREFERENCES = 16
MAX_PREFERENCE_LENGTH = 320

member_memory = Table(
    "chatwork_workspace_member_memory",
    metadata,
    Column("workspace_id", String, primary_key=True),
    Column("user_id", String, primary_key=True),
    Column("entries", JSONB, nullable=False),
    Column("revision", Integer, nullable=False),
)

_REMEMBER = re.compile(
    r"^(?:/remember|(?:please\s+)?remember(?:\s+that)?|"
    r"(?:hãy\s+)?(?:ghi\s+)?nhớ(?:\s+rằng)?)"
    r"(?:\s*:\s*|\s+)(.+)$",
    re.IGNORECASE,
)
_ADDRESS = re.compile(r"^(?:(?:to\s+)?call me|gọi tôi là)\s+", re.IGNORECASE)


def explicit_preference(request):
    # Only the current member message reaches this parser. Quotes from tools and
    # previous messages cannot create memory. Questions stay on the chat path.
    match = _REMEMBER.fullmatch(request.strip())
    if not match or (
        request.rstrip().endswith("?") and not request.startswith("/remember ")
    ):
        return None
    return match.group(1).strip()


def read_memory(conn, scope, *, lock=False):
    if lock:
        conn.execute(
            insert(member_memory)
            .values(**scope, entries=[], revision=0)
            .on_conflict_do_nothing()
        )
    query = select(member_memory.c.entries, member_memory.c.revision).filter_by(**scope)
    row = conn.execute(query.with_for_update() if lock else query).first()
    return (row.entries, row.revision) if row else ([], 0)


def save_preference(conn, scope, value, thread_id, turn_id):
    if len(value) > MAX_PREFERENCE_LENGTH:
        return "too_long"
    entries, revision = read_memory(conn, scope, lock=True)
    existing = next((item for item in entries if item["value"] == value), None)
    if existing:
        return "saved"
    address = _ADDRESS.match(value)
    if address:
        existing = next(
            (item for item in entries if _ADDRESS.match(item["value"])), None
        )
    if existing is None:
        if len(entries) >= MAX_PREFERENCES:
            return "full"
        existing = {"id": str(uuid4())}
        entries.append(existing)
    else:
        revision += 1
    existing.update(
        value=value,
        sourceThreadId=thread_id,
        sourceTurnId=turn_id,
        updatedAt=datetime.now(UTC).isoformat(),
    )
    conn.execute(
        member_memory.update()
        .filter_by(**scope)
        .values(entries=entries, revision=revision)
    )
    return "saved"


def change_preference(conn, scope, memory_id, value=None):
    entries, revision = read_memory(conn, scope, lock=True)
    item = next((entry for entry in entries if entry["id"] == memory_id), None)
    if not item:
        raise HTTPException(404, "Unknown member preference")
    if value is None:
        entries.remove(item)
    else:
        item.update(value=value, updatedAt=datetime.now(UTC).isoformat())
    # Keep this revision even when the last preference is removed. Turns
    # generated with earlier preferences must never reintroduce them.
    conn.execute(
        member_memory.update()
        .filter_by(**scope)
        .values(entries=entries, revision=revision + 1)
    )
    return entries
