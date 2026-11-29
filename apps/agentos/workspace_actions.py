"""Advance durable workspace writes from verified outcomes and the approved turn scope."""

import hashlib
import json
import re
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
from sqlalchemy import select, update

from workspace_storage import workspace_steps, workspace_turns


def completed_writes(conn, turn_id, write_tools):
    rows = conn.execute(
        select(workspace_steps.c.tool, workspace_steps.c.result)
        .where(
            workspace_steps.c.turn_id == turn_id,
            workspace_steps.c.tool.in_(write_tools),
            workspace_steps.c.status == "succeeded",
        )
        .order_by(workspace_steps.c.created, workspace_steps.c.id)
    )
    return [
        {
            "tool": tool,
            "arguments": result["proposed"],
            "outcome": result.get("outcome"),
        }
        for tool, result in rows
    ]


def bound_attachment(parent):
    result = parent["result"] or {}
    follow = result.get("followUp")
    outcome = result.get("outcome")
    if not (
        parent["tool"] == "tags_create"
        and parent["status"] == "succeeded"
        and isinstance(follow, dict)
        and follow.get("tool") == "contacts_add_tags"
        and isinstance(outcome, dict)
        and isinstance(outcome.get("id"), str)
        and re.fullmatch(r"\d{1,18}", outcome["id"])
        and outcome.get("name") == follow.get("tagName") == result["proposed"]["name"]
        and isinstance(follow.get("contactId"), str)
        and re.fullmatch(r"\d{1,18}", follow["contactId"])
    ):
        return None
    return {
        "tool": "contacts_add_tags",
        "code": "CONFIRMATION_REQUIRED",
        "parentStepId": parent["id"],
        "proposed": {
            "identifier": "id:" + follow["contactId"],
            "tagIds": [outcome["id"]],
        },
        "currentState": result["contactTagsBefore"],
    }


def parent_authorizes(conn, row):
    parent_id = (row["result"] or {}).get("parentStepId")
    if parent_id and row["tool"] == "contacts_add_tags":
        parent = (
            conn.execute(
                select(workspace_steps).where(
                    workspace_steps.c.id == parent_id,
                    workspace_steps.c.turn_id == row["turn_id"],
                )
            )
            .mappings()
            .first()
        )
        expected = bound_attachment(parent) if parent else None
        if expected and all(row["result"].get(k) == v for k, v in expected.items()):
            return parent["result"]["outcome"]
    return None


def advance_write(engine, row):
    """Lock the turn, select its next state, and lease at most one automatic callback."""
    with engine.begin() as conn:
        turn = (
            conn.execute(
                select(workspace_turns)
                .where(workspace_turns.c.id == row["id"])
                .with_for_update()
            )
            .mappings()
            .one()
        )
        cfg = dict(turn["config"])
        if (
            turn["state"] not in {"waiting", "thinking", "continuing"}
            or turn["native_id"] != row["native_id"]
            or not cfg.get("active_write")
        ):
            return turn, None
        step = (
            conn.execute(
                select(workspace_steps)
                .where(
                    workspace_steps.c.id == cfg["active_write"],
                    workspace_steps.c.turn_id == turn["id"],
                )
                .with_for_update()
            )
            .mappings()
            .one()
        )
        status = step["status"]
        proposal = step["result"] or {}
        values = {"state": "waiting", "text": ""}
        callback = None
        if status == "pending" and (
            cfg.get("execution_mode") == "full" or proposal.get("parentStepId")
        ):
            now = datetime.now(UTC)
            if proposal.get("dispatchAfter", "") <= now.isoformat():
                attempts = proposal.get("dispatchAttempts", 0)
                if attempts >= 3:
                    conn.execute(
                        update(workspace_steps)
                        .where(workspace_steps.c.id == step["id"])
                        .values(status="failed")
                    )
                    values["state"] = "answered"
                else:
                    conn.execute(
                        update(workspace_steps)
                        .where(workspace_steps.c.id == step["id"])
                        .values(
                            result=proposal
                            | {
                                "dispatchAttempts": attempts + 1,
                                "dispatchAfter": (
                                    now + timedelta(seconds=15 * (attempts + 1))
                                ).isoformat(),
                            }
                        )
                    )
                    callback = {
                        key: cfg["scope"][key] for key in ("workspace_id", "user_id")
                    } | {
                        "thread_id": turn["thread_id"],
                        "turn_id": turn["id"],
                        "step_id": step["id"],
                        "tool": "execute_write",
                    }
        elif step["tool"] == "messages_create" and not proposal.get(
            "continueAfterDelivery"
        ):
            # A standalone send ends in the receipt card. Delivery reconciliation
            # retains the original command and can outlive the model turn.
            values["state"] = "answered"
        elif status == "succeeded":
            if proposal.get("followUp"):
                child = bound_attachment(step)
                if child:
                    child_id = str(uuid4())
                    conn.execute(
                        workspace_steps.insert().values(
                            id=child_id,
                            turn_id=turn["id"],
                            tool=child["tool"],
                            status="pending",
                            fingerprint=hashlib.sha256(
                                json.dumps(
                                    [child["tool"], child["proposed"]], sort_keys=True
                                ).encode()
                            ).hexdigest(),
                            result=child,
                        )
                    )
                    values["config"] = cfg | {"active_write": child_id}
                else:
                    # The receipt did not bind the created tag to the reviewed plan.
                    values["state"] = "failed"
                    values["text"] = "agent_run_failed"
            else:
                cfg.pop("active_write")
                cfg["generation"] = step["id"]
                cfg["generation_started_at"] = datetime.now(UTC).isoformat()
                values |= {"state": "continuing", "native_id": None, "config": cfg}
        elif status in {"failed", "canceled", "running"} or (
            status == "unknown" and step["tool"] != "messages_create"
        ):
            values["state"] = "answered"
        if all(turn[key] == value for key, value in values.items()):
            return turn, callback
        updated = (
            conn.execute(
                update(workspace_turns)
                .where(workspace_turns.c.id == turn["id"])
                .values(**values)
                .returning(workspace_turns)
            )
            .mappings()
            .one()
        )
        return updated, callback


async def dispatch_authorized(client, builder_url, secret, callback):
    # Builder claims the persisted step before dispatching; ambiguous responses never
    # release that claim. An unclaimed callback may retry within the bounded lease.
    try:
        await client.post(
            builder_url.rstrip("/") + "/api/internal/agentos/workspace-tools",
            headers={"Authorization": "Bearer " + secret},
            json=callback,
        )
    except httpx.HTTPError:
        pass
