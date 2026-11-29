"""Refresh the outcome of the original outgoing command without dispatching it."""

from datetime import UTC, datetime, timedelta

import httpx
from sqlalchemy import Index, String, literal_column, select, text, update
from workspace_storage import workspace_steps, workspace_turns

# Static expressions keep prepared statements and the partial index identical.
due_at = literal_column("COALESCE(result ->> 'nextCheckAt', '')", type_=String())
unresolved_send = text(
    "tool = 'messages_create' AND status IN ('executing', 'queued', 'unknown')"
    " AND result ->> 'claimedAt' IS NOT NULL"
)
delivery_index = Index(
    "workspace_delivery_due",
    due_at,
    workspace_steps.c.created,
    postgresql_where=unresolved_send,
)


def pending_deliveries(workspace_ids, now):
    return (
        select(workspace_steps, workspace_turns.c.config)
        .join(workspace_turns, workspace_turns.c.id == workspace_steps.c.turn_id)
        .where(
            unresolved_send,
            workspace_turns.c.config["scope"]["workspace_id"]
            .as_string()
            .in_(workspace_ids),
            due_at <= now.isoformat(),
        )
        .order_by(due_at, workspace_steps.c.created)
        .limit(5)
        .with_for_update(of=workspace_steps, skip_locked=True)
    )


def settle_evidence(status, proposal, evidence, now):
    command_id = proposal["proposed"]["clientId"]
    if isinstance(evidence, dict) and evidence.get("commandId") == command_id:
        reported = evidence.get("status")
        if reported in {"queued", "failed"} or (
            reported == "succeeded"
            and isinstance(evidence.get("receipt"), str)
            and evidence["receipt"]
        ):
            return reported, {
                key: evidence[key]
                for key in ("commandId", "messageId", "receipt")
                if evidence.get(key)
            }
        if reported == "unknown":
            return "unknown", proposal.get("outcome")
    if datetime.fromisoformat(proposal["claimedAt"]) + timedelta(minutes=2) < now:
        status = "unknown"
    return status, proposal.get("outcome")


async def refresh_delivery(engine, client, builder_url, secret, workspace_ids):
    """Claim a bounded batch with short leases. Expired leases only retry inspection."""
    now = datetime.now(UTC)
    with engine.begin() as conn:
        rows = conn.execute(pending_deliveries(workspace_ids, now)).mappings().all()
        lease = (now + timedelta(seconds=60)).isoformat()
        for row in rows:
            conn.execute(
                update(workspace_steps)
                .where(workspace_steps.c.id == row["id"])
                .values(result=row["result"] | {"nextCheckAt": lease})
            )
    for row in rows:
        proposal = row["result"]
        evidence = None
        try:
            response = await client.post(
                builder_url.rstrip("/") + "/api/internal/agentos/workspace-tools",
                headers={"Authorization": "Bearer " + secret},
                json=row["config"]["scope"]
                | {
                    "run_id": row["turn_id"],
                    "tool": "inspect_message_delivery",
                    "arguments": {
                        "recipient": proposal["currentState"],
                        "clientId": proposal["proposed"]["clientId"],
                    },
                },
            )
            if response.status_code == 200:
                evidence = response.json()["result"]
        except (httpx.HTTPError, KeyError, ValueError, TypeError):
            pass
        checked = datetime.now(UTC)
        status, outcome = settle_evidence(row["status"], proposal, evidence, checked)
        checks = int(proposal.get("checks", 0)) + 1
        delay = min(3600, 4 * (2 ** min(10, checks)))
        with engine.begin() as conn:
            conn.execute(
                update(workspace_steps)
                .where(
                    workspace_steps.c.id == row["id"],
                    workspace_steps.c.status == row["status"],
                    workspace_steps.c.result["nextCheckAt"].as_string() == lease,
                )
                .values(
                    status=status,
                    result=proposal
                    | {
                        "outcome": outcome,
                        "checks": checks,
                        "nextCheckAt": (checked + timedelta(seconds=delay)).isoformat(),
                    },
                )
            )
