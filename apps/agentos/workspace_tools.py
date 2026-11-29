"""Typed ChatWork tools. The Builder owns authorization and domain operations."""

import hashlib
import json
from uuid import uuid4

import httpx
from chatwork_mcp import ChatWorkMcp, McpProtocolError
from sqlalchemy import func, select, update
from workspace_storage import workspace_steps, workspace_turns

TOOL_LIMIT = 8
TOOL_RESULT_BYTES = 96_000


MCP_READ_TOOLS = {
    "count_contacts": "analytics_unique_contact_profiles_count",
    "count_inbound_contacts": "analytics_inbound_contacts_by_channel",
    "list_waiting_conversations": "analytics_waiting_conversations",
    "list_recent_conversations": "conversations_list",
    "search_contacts": "contacts_list",
    "list_contact_messages": "contacts_list_messages",
    "list_tags": "tags_list",
    "list_working_hours": "working_hours_list",
    "get_working_hours": "working_hours_get",
    "get_workspace_settings": "workspace_settings_get",
}
MCP_WRITE_TOOLS = frozenset(
    {
        "tags_create",
        "tags_update",
        "working_hours_create",
        "working_hours_update",
        "workspace_settings_update",
    }
)


def make_workspace_tools(
    engine, *, client, builder_url, mcp_url, secret, scope, turn_id
):
    mcp = ChatWorkMcp(client, builder_url, mcp_url, secret, scope, turn_id)

    async def internal_message_range(args):
        response = await client.post(
            builder_url.rstrip("/") + "/api/internal/agentos/workspace-tools",
            headers={"Authorization": "Bearer " + secret},
            json=scope
            | {"run_id": turn_id, "tool": "list_contact_messages", "arguments": args},
        )
        if response.status_code != 200:
            raise McpProtocolError(
                f"ChatWork denied the message range (HTTP {response.status_code})"
            )
        if len(response.content) > TOOL_RESULT_BYTES:
            raise McpProtocolError(
                "Message range is too large. Choose a smaller page size."
            )
        return response.json()["result"]

    async def call(name, /, **kwargs):
        args = {key: value for key, value in kwargs.items() if value is not None}
        is_write = name in MCP_WRITE_TOOLS
        fingerprint = hashlib.sha256(
            json.dumps([name, args], sort_keys=True).encode()
        ).hexdigest()
        step_id = str(uuid4())
        with engine.begin() as conn:
            # Serialize step admission, including when the model proposes parallel calls.
            conn.execute(
                select(workspace_turns.c.id)
                .where(workspace_turns.c.id == turn_id)
                .with_for_update()
            ).scalar_one()
            prior = conn.execute(
                select(workspace_steps.c.status, workspace_steps.c.result).where(
                    workspace_steps.c.turn_id == turn_id,
                    workspace_steps.c.fingerprint == fingerprint,
                )
            ).first()
            if prior is not None:
                return {
                    "error": "This exact operation has already been attempted in the current request. Do not repeat it.",
                    "previous_status": prior.status,
                    "previous_result": prior.result,
                }
            if is_write and conn.scalar(
                select(workspace_steps.c.id)
                .where(
                    workspace_steps.c.turn_id == turn_id,
                    workspace_steps.c.tool.in_(MCP_WRITE_TOOLS),
                )
                .limit(1)
            ):
                return {"error": "Only one change can be proposed per request."}
            count = conn.scalar(
                select(func.count())
                .select_from(workspace_steps)
                .where(workspace_steps.c.turn_id == turn_id)
            )
            if count >= TOOL_LIMIT:
                return {"error": "Tool step limit reached. Report the partial result."}
            conn.execute(
                workspace_steps.insert().values(
                    id=step_id,
                    turn_id=turn_id,
                    tool=name,
                    fingerprint=fingerprint,
                    status="running",
                )
            )

        status = "failed"
        try:
            if name == "list_contact_messages" and (args.get("from") or args.get("to")):
                # The public MCP message tool offers keyset paging but no date-range query.
                result = await internal_message_range(args)
                status = "succeeded"
            elif is_write:
                current = None
                current_tool = {
                    "tags_update": ("tags_get", {"idOrName": args.get("id")}),
                    "working_hours_update": (
                        "working_hours_get",
                        {"id": args.get("id")},
                    ),
                    "workspace_settings_update": ("workspace_settings_get", {}),
                }.get(name)
                if current_tool:
                    failed, current = await mcp.call(*current_tool)
                    if failed or not isinstance(current, dict):
                        raise McpProtocolError(
                            "ChatWork could not verify the current value."
                        )
                failed, preview = await mcp.call(name, args)
                if (
                    failed
                    and isinstance(preview, dict)
                    and preview.get("code") == "CONFIRMATION_REQUIRED"
                    and preview.get("tool") == name
                    and preview.get("proposed") == args
                ):
                    result = preview | (
                        {"currentState": current} if current is not None else {}
                    )
                    status = "pending"
                else:
                    result = {
                        "error": "ChatWork did not return a usable change preview."
                    }
            else:
                mcp_args = to_mcp_args(name, args)
                failed, result = await mcp.call(MCP_READ_TOOLS[name], mcp_args)
                if failed:
                    result = {
                        "error": "ChatWork MCP rejected this tool request.",
                        **{
                            key: result[key]
                            for key in ("code", "http_status")
                            if isinstance(result, dict) and key in result
                        },
                    }
                else:
                    result = project_read_result(name, result)
                    status = "succeeded"
        except McpProtocolError as exc:
            result = {"error": str(exc)}
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            status = "unknown"
            result = {"error": "No verified result was received from ChatWork."}

        evidence = result
        if (
            name == "list_contact_messages"
            and status == "succeeded"
            and isinstance(result, dict)
        ):
            # The model receives the bounded message text. The visible trace carries
            # the same source identifiers without another copy of message contents.
            evidence = {
                **result,
                "messages": [
                    {
                        key: value
                        for key, value in msg.items()
                        if key
                        in {
                            "id",
                            "messageId",
                            "conversationId",
                            "contactId",
                            "contactInboxId",
                            "createdAt",
                            "href",
                            "channel",
                            "direction",
                        }
                    }
                    for msg in result.get("messages", [])
                    if isinstance(msg, dict)
                ],
            }
        with engine.begin() as conn:
            conn.execute(
                update(workspace_steps)
                .where(workspace_steps.c.id == step_id)
                .values(status=status, result=evidence)
            )
        if status == "pending":
            return {"status": "awaiting_confirmation", "tool": name, "step_id": step_id}
        return result

    async def count_contacts():
        """Count current contact records in the workspace."""
        return await call("count_contacts")

    async def count_inbound_contacts(from_time: str, to: str):
        """Count distinct contacts with inbound messages and break down by channel. Supply ISO UTC timestamps, with the upper bound exclusive."""
        return await call("count_inbound_contacts", **{"from": from_time, "to": to})

    async def list_waiting_conversations(
        limit: int | None = None,
        from_time: str | None = None,
        to: str | None = None,
    ):
        """List conversations waiting for a human reply. For a follow-up to inbound counts, pass the same ISO UTC range, with the upper bound exclusive."""
        return await call(
            "list_waiting_conversations",
            **{"limit": limit, "from": from_time, "to": to},
        )

    async def search_contacts(query: str, limit: int | None = None):
        """Find matching contact records. If several records match, ask which one the member means."""
        return await call("search_contacts", query=query, limit=limit)

    async def list_recent_conversations(limit: int = 10):
        """Inspect recent conversations and their last visible messages. The list is ordered by conversation activity and can include staff or bot replies. Identify the latest customer sender among messages actually inspected."""
        return await call("list_recent_conversations", limit=limit)

    async def list_contact_messages(
        contact_id: str,
        from_time: str | None = None,
        to: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ):
        """Read conversation messages for a verified contact ID. Supply ISO UTC bounds for a date range. If nextCursor is returned, reuse the same contact and date bounds with that cursor."""
        return await call(
            "list_contact_messages",
            **{
                "contact_id": contact_id,
                "from": from_time,
                "to": to,
                "limit": limit,
                "cursor": cursor,
            },
        )

    async def list_tags(query: str | None = None, limit: int | None = None):
        """List ChatWork tags and their IDs."""
        return await call("list_tags", query=query, limit=limit)

    async def list_working_hours():
        """List workspace working-hours schedules."""
        return await call("list_working_hours")

    async def get_working_hours(schedule_id: str):
        """Read a specific work schedule before proposing changes to it."""
        return await call("get_working_hours", id=schedule_id)

    async def get_workspace_settings():
        """Read current workspace settings before proposing a configuration change."""
        return await call("get_workspace_settings")

    async def create_tag(name: str):
        """Prepare a new workspace tag. A person has to confirm it in ChatWork."""
        return await call("tags_create", name=name)

    async def rename_tag(tag_id: str, name: str):
        """Prepare a rename using the verified workspace tag ID. A person has to confirm it."""
        return await call("tags_update", id=tag_id, name=name)

    async def create_working_hours(
        name: str,
        intervals: list[dict[str, int]] | None = None,
    ):
        """Prepare a work schedule. Weekday 0 is Sunday and 6 is Saturday. Use minutes since midnight. A person has to confirm it."""
        return await call("working_hours_create", name=name, intervals=intervals)

    async def update_working_hours(
        schedule_id: str,
        name: str | None = None,
        intervals: list[dict[str, int]] | None = None,
    ):
        """Prepare a change to one work schedule. First read the schedule and preserve every unchanged interval. Supplied intervals fully replace the weekly schedule. Weekday 0 is Sunday and 6 is Saturday. Use minutes since local midnight. A person has to confirm it."""
        return await call(
            "working_hours_update", id=schedule_id, name=name, intervals=intervals
        )

    async def update_workspace_settings(
        timezone: str | None = None,
        language: str | None = None,
        brand_color: str | None = None,
        target_country: str | None = None,
        smart_response_delay_seconds: int | None = None,
    ):
        """Prepare a workspace timezone, language, brand color, target country or reply delay change. A person has to confirm it."""
        return await call(
            "workspace_settings_update",
            timezone=timezone,
            language=language,
            brandColor=brand_color,
            targetCountry=target_country,
            smartResponseDelaySeconds=smart_response_delay_seconds,
        )

    return [
        count_contacts,
        count_inbound_contacts,
        list_waiting_conversations,
        list_recent_conversations,
        search_contacts,
        list_contact_messages,
        list_tags,
        list_working_hours,
        get_working_hours,
        get_workspace_settings,
        create_tag,
        rename_tag,
        create_working_hours,
        update_working_hours,
        update_workspace_settings,
    ]


def to_mcp_args(name, args):
    if name == "list_recent_conversations":
        return {"view": "compact", "perPage": max(1, min(args["limit"], 20))}
    if name == "search_contacts":
        return {
            "keyword": args["query"],
            "perPage": min(args.get("limit", 20), 50),
            "withCount": False,
        }
    if name == "list_tags":
        return {
            "perPage": min(args.get("limit", 20), 50),
            **({"name": args["query"]} if "query" in args else {}),
        }
    if name == "list_contact_messages":
        return {
            "identifier": f"id:{args['contact_id']}",
            "perPage": min(args.get("limit", 20), 50),
            **({"cursor": args["cursor"]} if "cursor" in args else {}),
        }
    if name == "list_working_hours":
        return {"perPage": 50}
    return args


def project_read_result(name, result):
    if name == "list_recent_conversations":
        conversations = []
        for item in result["data"]:
            messages = item.get("messages") or []
            if not messages:
                continue
            message = messages[0]
            contact = item.get("contact") or {}
            conversations.append(
                {
                    "id": item["id"],
                    "contactName": contact.get("fullName"),
                    "lastMessage": {
                        key: message[key]
                        for key in ("id", "createdAt", "senderType", "messageType")
                        if key in message
                    },
                }
            )
        return {
            "conversations": conversations,
            "truncated": bool(result.get("nextCursor")),
        }
    if name == "search_contacts":
        return {
            "contacts": [
                {"id": contact["id"], "name": contact.get("fullName")}
                for contact in result["data"]
            ]
        }
    if name == "list_tags":
        return {
            "tags": [{"id": tag["id"], "name": tag["name"]} for tag in result["data"]],
            "truncated": result.get("pageCount", 1) > 1,
        }
    if name == "list_working_hours":
        return {
            "schedules": [
                {key: s[key] for key in ("id", "name", "intervals") if key in s}
                for s in result["data"]
            ],
            "truncated": result.get("pageCount", 1) > 1,
        }
    if name == "list_contact_messages":
        messages = [
            {
                **{
                    key: msg[key]
                    for key in ("id", "createdAt", "senderType")
                    if key in msg
                },
                "text": msg["text"][:1000]
                if isinstance(msg.get("text"), str)
                else None,
            }
            for msg in result["data"]
            if not msg.get("deletedAt") and msg.get("messageType") != "activity"
        ]
        return {
            "messages": messages,
            "nextCursor": result.get("nextCursor"),
            "truncated": bool(result.get("nextCursor")),
            "conversationId": next(
                (
                    msg["conversationId"]
                    for msg in result["data"]
                    if msg.get("conversationId")
                ),
                None,
            ),
        }
    return result
