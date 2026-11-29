"""Typed ChatWork tools. The Builder owns authorization and domain operations."""

import hashlib
import json
import re
from uuid import uuid4

import httpx
from sqlalchemy import func, select, update

from chatwork_mcp import ChatWorkMcp, McpProtocolError
from workspace_storage import latest_delivery, workspace_steps, workspace_turns

TOOL_LIMIT = 8
TOOL_RESULT_BYTES = 96_000


MCP_READ_TOOLS = {
    "count_contacts": "analytics_unique_contact_profiles_count",
    "count_inbound_contacts": "analytics_inbound_contacts_by_channel",
    "list_waiting_conversations": "analytics_waiting_conversations",
    "list_recent_conversations": "conversations_list",
    "list_latest_inbound_messages": "analytics_latest_inbound_messages",
    "list_conversation_messages": "messages_list_evidence",
    "get_conversation_message": "messages_get",
    "search_contacts": "contacts_list",
    "list_contact_messages": "contacts_list_messages",
    "list_tags": "tags_list",
    "list_working_hours": "working_hours_list",
    "get_working_hours": "working_hours_get",
    "get_workspace_settings": "workspace_settings_get",
}
MCP_READ_ALIASES = {operation: name for name, operation in MCP_READ_TOOLS.items()}
MCP_READ_ALIASES["messages_list"] = "list_contact_messages"
MCP_WRITE_TOOLS = frozenset(
    {
        "messages_create",
        "contacts_add_tags",
        "tags_create",
        "tags_update",
        "working_hours_create",
        "working_hours_update",
        "workspace_settings_update",
    }
)


def schema_allows_null(schema):
    # The MCP executor fills null defaults for type:null and anyOf, recursively.
    if not isinstance(schema, dict):
        return False
    variants = schema.get("anyOf")
    return schema.get("type") == "null" or (
        isinstance(variants, list)
        and any(schema_allows_null(option) for option in variants)
    )


def reserved_argument(key):
    return key.startswith("_") or key in {
        "workspaceId",
        "workspace_id",
        "native",
        "assign_to",
        "continue_after_delivery",
        "execution_mode",
        "executionMode",
    }


async def matches_preview(mcp, name, submitted, proposed, *, native):
    if not isinstance(proposed, dict) or not submitted.keys() <= proposed.keys():
        return False
    # JSON booleans and numbers are distinct even though True == 1 in Python.
    original = {key: proposed[key] for key in submitted}
    if json.dumps(original, sort_keys=True) != json.dumps(submitted, sort_keys=True):
        return False
    added = proposed.keys() - submitted.keys()
    if not added:
        return True
    if not native or any(
        reserved_argument(key) or proposed[key] is not None for key in added
    ):
        return False
    failed, result = await mcp.search(name, {name})
    if failed or not isinstance(result, dict):
        return False
    definitions = [
        item["inputSchema"]
        for item in result.get("matches", [])
        if isinstance(item, dict)
        and item.get("name") == name
        and isinstance(item.get("inputSchema"), dict)
    ]
    if len(definitions) != 1:
        return False
    schema = definitions[0]
    required = schema.get("required")
    fields = schema.get("properties")
    if (
        not isinstance(required, list)
        or not all(isinstance(key, str) for key in required)
        or not isinstance(fields, dict)
    ):
        return False
    defaults = {
        key
        for key in required
        if key not in submitted and schema_allows_null(fields.get(key))
    }
    return added == defaults


def make_workspace_tools(
    engine,
    *,
    client,
    builder_url,
    mcp_url,
    secret,
    scope,
    turn_id,
    mcp_groups=None,
    mcp_operations=(),
    mcp_write_operations=(),
    generation=None,
):
    mcp = ChatWorkMcp(client, builder_url, mcp_url, secret, scope, turn_id)

    groups = set(mcp_groups if mcp_groups is not None else ("read", "crm", "settings"))
    operations = set(mcp_operations) if groups else set()
    write_tools = MCP_WRITE_TOOLS | (operations & set(mcp_write_operations))
    # A queued turn can carry discovery names from an earlier Builder.
    if not groups.intersection({"read", "api_contacts"}):
        operations.discard("contacts_get")
    if not groups.intersection({"read", "api_inbox"}):
        operations.difference_update(("conversations_list", "conversations_get"))

    async def internal_message_range(args):
        response = await client.post(
            builder_url.rstrip("/") + "/api/internal/agentos/workspace-tools",
            headers={"Authorization": "Bearer " + secret},
            json=scope
            | {"run_id": turn_id, "tool": "list_contact_messages", "arguments": args},
        )
        if response.status_code != 200:
            try:
                diagnostic = response.json()
            except ValueError:
                diagnostic = {}
            return {
                "error": "ChatWork could not read this message range.",
                **safe_read_error(diagnostic, response.status_code),
            }
        if len(response.content) > TOOL_RESULT_BYTES:
            raise McpProtocolError(
                "Message range is too large. Choose a smaller page size."
            )
        return response.json()["result"]

    async def verified_contact(contact_id):
        if not isinstance(contact_id, str) or not re.fullmatch(
            r"[0-9]{1,24}", contact_id
        ):
            raise McpProtocolError(
                "Select one contact from the workspace search results."
            )
        response = await client.post(
            builder_url.rstrip("/") + "/api/internal/agentos/workspace-tools",
            headers={"Authorization": "Bearer " + secret},
            json=scope
            | {
                "run_id": turn_id,
                "tool": "prepare_tag_contact",
                "arguments": {"contactId": contact_id},
            },
        )
        response.raise_for_status()
        contact = response.json()["result"]
        if contact.get("contactId") != contact_id or not isinstance(
            contact.get("contactName"), str
        ):
            raise McpProtocolError("ChatWork could not verify this contact.")
        return {"contactId": contact_id, "contactName": contact["contactName"]}

    async def contact_tag_snapshot(identifier):
        failed, current = await mcp.call(
            "contacts_list_tags", {"identifier": identifier}
        )
        if (
            failed
            or not isinstance(current, dict)
            or not isinstance(current.get("data"), list)
        ):
            raise McpProtocolError("ChatWork could not verify this contact's tags.")
        return current

    async def call(
        name,
        /,
        *,
        native=False,
        assign_to=None,
        continue_after_delivery=False,
        **kwargs,
    ):
        args = (
            kwargs
            if native
            else {key: value for key, value in kwargs.items() if value is not None}
        )
        is_write = name in write_tools
        fingerprint = hashlib.sha256(
            json.dumps([name, args], sort_keys=True).encode()
        ).hexdigest()
        step_id = str(uuid4())
        with engine.begin() as conn:
            # Serialize step admission, including when the model proposes parallel calls.
            turn = conn.execute(
                select(workspace_turns.c.state, workspace_turns.c.config)
                .where(workspace_turns.c.id == turn_id)
                .with_for_update()
            ).one()
            if (
                turn.state not in {"thinking", "continuing"}
                or turn.config.get("generation") != generation
                or turn.config.get("memory_status")
            ):
                return {"error": "This part of the request has ended."}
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
            if turn.config.get("active_write"):
                return {
                    "error": "Wait for the recorded change to settle before using more tools."
                }
            count = conn.scalar(
                select(func.count())
                .select_from(workspace_steps)
                .where(workspace_steps.c.turn_id == turn_id)
            )
            if count + (2 if assign_to else 1) > TOOL_LIMIT:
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
            if is_write:
                conn.execute(
                    update(workspace_turns)
                    .where(workspace_turns.c.id == turn_id)
                    .values(config=turn.config | {"active_write": step_id})
                )

        status = "failed"
        try:
            if name == "get_message_delivery":
                await mcp.grant()
                with engine.connect() as conn:
                    receipt = latest_delivery(
                        conn, turn_id, scope, args.get("operation_id")
                    )
                result = {"delivery": receipt}
                status = "succeeded"
            elif name == "search_tools":
                failed, found = await mcp.search(args["query"], operations)
                if failed or not isinstance(found, dict):
                    raise McpProtocolError("ChatWork tool search is unavailable.")
                result = {
                    "matches": [
                        recipient_search_definition(item)
                        if item.get("name") == "contacts_list"
                        and not groups.intersection({"read", "api_contacts"})
                        else item
                        for item in found.get("matches", [])
                        if item.get("name") in operations
                    ]
                }
                status = "succeeded"
            elif native and not is_write:
                failed, result = await mcp.call(name, args)
                if failed:
                    result = {
                        "error": "ChatWork MCP rejected this tool request.",
                        **safe_read_error(result),
                    }
                else:
                    alias = MCP_READ_ALIASES.get(name)
                    if alias:
                        result = project_read_result(alias, result, args)
                    status = "succeeded"
            elif name == "list_contact_messages" and (
                args.get("from") or args.get("to")
            ):
                # The public MCP message tool offers keyset paging but no date-range query.
                result = await internal_message_range(args)
                status = "failed" if "error" in result else "succeeded"
            elif is_write:
                current = None
                follow_up = None
                if assign_to:
                    contact = await verified_contact(assign_to)
                    snapshot = await contact_tag_snapshot("id:" + assign_to)
                    follow_up = {
                        "tool": "contacts_add_tags",
                        **contact,
                        "tagName": args["name"],
                    }
                if name == "contacts_add_tags":
                    identifier = args.get("identifier", "")
                    if (
                        not isinstance(identifier, str)
                        or not identifier.startswith("id:")
                        or not isinstance(args.get("tagIds"), list)
                        or len(args["tagIds"]) != 1
                        or not isinstance(args["tagIds"][0], str)
                        or not re.fullmatch(r"[0-9]{1,24}", args["tagIds"][0])
                    ):
                        raise McpProtocolError(
                            "Select one contact and one verified tag."
                        )
                    await verified_contact(identifier[3:])
                    current = await contact_tag_snapshot(identifier)
                if name == "messages_create":
                    response = await client.post(
                        builder_url.rstrip("/")
                        + "/api/internal/agentos/workspace-tools",
                        headers={"Authorization": "Bearer " + secret},
                        json=scope
                        | {
                            "run_id": turn_id,
                            "tool": "prepare_message",
                            "arguments": args,
                        },
                    )
                    if response.status_code != 200:
                        raise McpProtocolError(
                            "ChatWork could not verify this direct Zalo Account recipient or send permission. Check the selected conversation and inbox."
                        )
                    prepared = response.json()["result"]
                    args, current = prepared["proposed"], prepared["currentState"]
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
                    and await matches_preview(
                        mcp, name, args, preview.get("proposed"), native=native
                    )
                ):
                    result = {
                        key: preview[key]
                        for key in (
                            "code",
                            "tool",
                            "proposed",
                            "policy",
                            "currentState",
                            "currentStateUnavailable",
                        )
                        if key in preview
                    } | ({"currentState": current} if current is not None else {})
                    if continue_after_delivery:
                        result["continueAfterDelivery"] = True
                    if follow_up:
                        result |= {"followUp": follow_up, "contactTagsBefore": snapshot}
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
                        **safe_read_error(result),
                    }
                else:
                    result = project_read_result(name, result, args)
                    status = "succeeded"
        except McpProtocolError as exc:
            result = {"error": str(exc)}
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            # A read-only preview cannot dispatch a message, even on transport failure.
            status = "failed" if name == "messages_create" else "unknown"
            result = {"error": "No verified result was received from ChatWork."}

        if len(json.dumps(result, ensure_ascii=False).encode()) > TOOL_RESULT_BYTES:
            status = "failed"
            result = {
                "error": "Result too large. Narrow the query or request a smaller page."
            }
        evidence = (
            read_trace(name, result, native=native) if status == "succeeded" else result
        )
        with engine.begin() as conn:
            if status == "pending" and native:
                prior = conn.scalar(
                    select(workspace_steps.c.id)
                    .where(
                        workspace_steps.c.turn_id == turn_id,
                        workspace_steps.c.id != step_id,
                        workspace_steps.c.tool == name,
                        workspace_steps.c.result["proposed"] == result["proposed"],
                    )
                    .limit(1)
                )
                if prior:
                    status = "failed"
                    result = evidence = {
                        "error": "This exact workspace change already has a recorded step."
                    }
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
        """Find contacts and their conversation and named channel inboxes. If several people or inboxes match, show the choices and ask the member to select one before preparing a message."""
        if (
            not query.strip()
            or len(query.strip()) > 120
            or (limit is not None and (type(limit) is not int or not 1 <= limit <= 20))
        ):
            return {
                "error": "Supply a recipient name or ID (1–120 characters) and a page size of 1–20."
            }
        return await call("search_contacts", query=query.strip(), limit=limit)

    async def list_recent_conversations(limit: int = 10, cursor: str | None = None):
        """List conversations by activity, including staff and bot replies. For who just messaged, use list_latest_inbound_messages."""
        return await call("list_recent_conversations", limit=limit, cursor=cursor)

    async def list_latest_inbound_messages(
        limit: int = 10,
        from_time: str | None = None,
        to: str | None = None,
        cursor: str | None = None,
    ):
        """Read the newest customer messages across the workspace, including conversations answered later. ISO time bounds include from and exclude to; use the returned timezone and nextCursor."""
        return await call(
            "list_latest_inbound_messages",
            **{"limit": limit, "from": from_time, "to": to, "cursor": cursor},
        )

    async def list_conversation_messages(
        conversation_id: str,
        limit: int = 20,
        from_time: str | None = None,
        to: str | None = None,
        cursor: str | None = None,
    ):
        """Read this verified conversation's messages across senders. Pass its conversationId from a source. Pass nextCursor with unchanged ISO date bounds to continue."""
        return await call(
            "list_conversation_messages",
            **{
                "conversationId": conversation_id,
                "limit": limit,
                "from": from_time,
                "to": to,
                "cursor": cursor,
            },
        )

    async def get_conversation_message(
        conversation_id: str, message_id: str, created_at: str
    ):
        """Reopen one source message by its exact conversationId, messageId and createdAt returned by a message tool."""
        return await call(
            "get_conversation_message",
            conversationId=conversation_id,
            messageId=message_id,
            createdAt=created_at,
        )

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

    async def get_message_delivery(operation_id: str | None = None):
        """Check the current stored channel outcome of one send in this chat. Omit the operation ID for the latest send. No message will be sent."""
        return await call("get_message_delivery", operation_id=operation_id)

    async def prepare_message(
        conversation_id: str,
        contact_id: str,
        contact_inbox_id: str,
        text: str,
        continue_after_delivery: bool = False,
    ):
        """Prepare a plain text reply to one verified direct Zalo Account inbox. Use only for an explicit member send request. Look up the contact and available inboxes first. Ask the member to choose if names or inboxes are ambiguous. Set continue_after_delivery only when the request includes additional actions after this send has been acknowledged."""
        return await call(
            "messages_create",
            continue_after_delivery=continue_after_delivery,
            conversationId=conversation_id,
            contactId=contact_id,
            contactInboxId=contact_inbox_id,
            text=text,
        )

    async def create_tag(name: str):
        """Create a new workspace tag. Use create_tag_and_assign if the request also asks to assign the new tag."""
        return await call("tags_create", name=name)

    async def create_tag_and_assign(name: str, contact_id: str):
        """Create a tag and then attach the new tag to one verified contact. Look up the contact first and clarify ambiguity. Both actions form one approval plan."""
        return await call("tags_create", name=name, assign_to=contact_id)

    async def add_tag_to_contact(contact_id: str, tag_id: str):
        """Add one existing verified workspace tag to one verified contact. Resolve both IDs first."""
        return await call(
            "contacts_add_tags", identifier="id:" + contact_id, tagIds=[tag_id]
        )

    async def rename_tag(tag_id: str, name: str):
        """Prepare a rename using the verified workspace tag ID. Execution follows the member’s selected mode."""
        return await call("tags_update", id=tag_id, name=name)

    async def create_working_hours(
        name: str,
        intervals: list[dict[str, int]] | None = None,
    ):
        """Prepare a work schedule. Weekday 0 is Sunday and 6 is Saturday. Use minutes since midnight. Execution follows the member’s selected mode."""
        return await call("working_hours_create", name=name, intervals=intervals)

    async def update_working_hours(
        schedule_id: str,
        name: str | None = None,
        intervals: list[dict[str, int]] | None = None,
    ):
        """Prepare a change to one work schedule. First read the schedule and preserve every unchanged interval. Supplied intervals fully replace the weekly schedule. Weekday 0 is Sunday and 6 is Saturday. Use minutes since local midnight. Execution follows the member’s selected mode."""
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
        """Prepare a workspace timezone, language, brand color, target country or reply delay change. Execution follows the member’s selected mode."""
        return await call(
            "workspace_settings_update",
            timezone=timezone,
            language=language,
            brandColor=brand_color,
            targetCountry=target_country,
            smartResponseDelaySeconds=smart_response_delay_seconds,
        )

    async def search_tools(query: str):
        """Find available ChatWork MCP operations and their parameter schemas."""
        return await call("search_tools", query=query[:300])

    async def call_tool(operation: str, arguments: dict):
        """Call a permitted MCP operation discovered by search_tools. Use prepare_message for sending."""
        if operation not in operations or operation in {"messages_create", "token_get"}:
            return {
                "error": "Unavailable through generic dispatch. Use the verified recipient tool for sends."
            }
        if operation == "contacts_list" and not groups.intersection(
            {"read", "api_contacts"}
        ):
            if not isinstance(arguments.get("keyword"), str) or set(arguments) - {
                "keyword",
                "perPage",
            }:
                return {
                    "error": "Recipient search accepts a name or ID in keyword and an optional perPage."
                }
            return await search_contacts(arguments["keyword"], arguments.get("perPage"))
        if any(reserved_argument(key) for key in arguments):
            return {"error": "Reserved MCP argument."}
        return await call(operation, native=True, **arguments)

    tools = [
        count_contacts,
        count_inbound_contacts,
        list_waiting_conversations,
        list_recent_conversations,
        list_latest_inbound_messages,
        list_conversation_messages,
        get_conversation_message,
        search_contacts,
        list_contact_messages,
        list_tags,
        list_working_hours,
        get_working_hours,
        get_workspace_settings,
        prepare_message,
        get_message_delivery,
        create_tag,
        rename_tag,
        create_tag_and_assign,
        add_tag_to_contact,
        create_working_hours,
        update_working_hours,
        update_workspace_settings,
    ]
    allowed = set(MCP_READ_TOOLS) if "read" in groups else set()
    if groups.intersection({"crm", "api_contacts"}):
        allowed.update(
            (
                "list_tags",
                "create_tag",
                "rename_tag",
                "create_tag_and_assign",
                "add_tag_to_contact",
                "search_contacts",
            )
        )
    if "settings" in groups:
        allowed.update(
            (
                "list_working_hours",
                "get_working_hours",
                "get_workspace_settings",
                "create_working_hours",
                "update_working_hours",
                "update_workspace_settings",
            )
        )
    if "send" in groups:
        allowed.update(("prepare_message", "search_contacts"))
    if groups.intersection({"send", "read"}):
        allowed.add("get_message_delivery")
    selected = [func for func in tools if func.__name__ in allowed]
    if operations:
        selected.extend((search_tools, call_tool))
    return selected


def recipient_search_definition(item):
    return {
        "name": item["name"],
        "description": "Find named recipients and their channel inboxes by name or contact ID.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "keyword": {"type": "string", "minLength": 1, "maxLength": 120},
                "perPage": {"type": "integer", "minimum": 1, "maximum": 20},
            },
            "required": ["keyword"],
            "additionalProperties": False,
        },
    }


def to_mcp_args(name, args):
    if name == "list_recent_conversations":
        return {
            "view": "compact",
            "perPage": max(1, min(args["limit"], 20)),
            **({"cursor": args["cursor"]} if args.get("cursor") else {}),
        }
    if name == "search_contacts":
        return {
            "keyword": args["query"],
            "view": "recipients",
            "perPage": args.get("limit", 20),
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


def safe_read_error(result, http_status=None):
    data = result if isinstance(result, dict) else {}
    status = http_status or data.get("http_status")
    code = data.get("code")
    if not isinstance(code, str) or code not in {
        "invalid_arguments",
        "invalid_cursor",
        "builder_http_error",
        "builder_connection_failed",
        "builder_timeout",
        "tool_not_found",
        "mcp_tool_error",
        "validation",
        "notFound",
    }:
        code = "builder_http_error"
    if status in (401, 403):
        code = "access_denied"
    if status == 404:
        code = "not_found_or_inaccessible"
    field = data.get("field")
    return {
        "code": code,
        **({"http_status": status} if isinstance(status, int) else {}),
        **(
            {"field": field}
            if field
            in (
                "contact_id",
                "contactId",
                "identifier",
                "conversationId",
                "messageId",
                "createdAt",
                "from",
                "to",
                "cursor",
                "limit",
            )
            else {}
        ),
    }


def read_trace(name, result, *, native=False):
    if native:
        alias = MCP_READ_ALIASES.get(name)
        if alias not in (
            "list_recent_conversations",
            "list_latest_inbound_messages",
            "list_conversation_messages",
            "list_contact_messages",
            "get_conversation_message",
        ):
            return {"operation": name}
        name = alias
    if name == "search_tools":
        return {"operations": [item["name"] for item in result.get("matches", [])]}
    if not isinstance(result, dict):
        return result
    reference_fields = {
        "messageId",
        "conversationId",
        "contactId",
        "contactInboxId",
        "inboxId",
        "createdAt",
        "direction",
        "channel",
        "recalled",
        "hidden",
        "attachmentTypes",
    }
    if name == "list_recent_conversations":
        sources = [
            row.get("lastMessage") or {"conversationId": row.get("conversationId")}
            for row in result.get("conversations", [])
        ]
    elif name in (
        "list_latest_inbound_messages",
        "get_conversation_message",
        "list_conversation_messages",
        "list_contact_messages",
    ):
        sources = result.get("messages", [])
    else:
        return result
    return {
        **{
            key: result[key]
            for key in ("conversationId", "timezone", "nextCursor", "truncated")
            if key in result
        },
        "messages": [
            {key: msg[key] for key in reference_fields if key in msg} for msg in sources
        ],
    }


def json_object(value):
    return value if isinstance(value, dict) else {}


def bounded_text(value, limit):
    return value[:limit] if isinstance(value, str) else None


def project_quote(zalo):
    if zalo.get("retainedQuote"):
        return {"recalled": True, "text": None, "senderName": None}
    quote = json_object(
        zalo.get("quote") or json_object(zalo.get("group")).get("quote")
    )
    if quote:
        return {
            "recalled": False,
            "text": bounded_text(quote.get("text"), 300),
            "senderName": bounded_text(quote.get("senderName"), 255),
        }
    return None


def project_message(message, *, conversation_id=None, contact_id=None, inbox=None):
    inbox = inbox or {}
    zalo = json_object(json_object(message.get("contentAttributes")).get("zaloAccount"))
    lifecycle = json_object(zalo.get("lifecycle"))
    recalled = bool(lifecycle.get("recalled"))
    hidden = bool(message.get("deletedAt") or lifecycle.get("localHiddenAt"))
    text = message.get("text")
    return {
        "messageId": message["id"],
        "conversationId": message.get("conversationId") or conversation_id,
        "contactId": contact_id
        or (
            message.get("senderId") if message.get("senderType") == "contact" else None
        ),
        "contactInboxId": message.get("contactInboxId"),
        "inboxId": inbox.get("inboxId"),
        "channel": inbox.get("channel"),
        "createdAt": message.get("createdAt"),
        "senderType": message.get("senderType"),
        "senderId": message.get("senderId"),
        "direction": message.get("messageType"),
        "recalled": recalled,
        "hidden": hidden,
        "quote": None if hidden or recalled else project_quote(zalo),
        "text": text[:1000]
        if isinstance(text, str) and not (recalled or hidden)
        else None,
        "attachmentTypes": []
        if hidden or recalled
        else sorted(
            {
                a["fileType"]
                for a in message.get("attachments") or []
                if a.get("fileType")
            }
        ),
        "attachmentCount": 0
        if hidden or recalled
        else message.get("attachmentCount", len(message.get("attachments") or [])),
        "parentId": None if hidden or recalled else message.get("parentId"),
    }


def project_read_result(name, result, args=None):
    args = args or {}
    if name == "get_conversation_message":
        return {
            "conversationId": result.get("conversationId"),
            "messages": [project_message(result)],
        }
    if name == "list_recent_conversations":
        conversations = []
        for item in result["data"]:
            contact = item.get("contact") or {}
            messages = item.get("messages") or []
            last = None
            if messages:
                message = messages[0]
                inbox = next(
                    (
                        i
                        for i in item.get("contactInboxes") or []
                        if i["id"] == message.get("contactInboxId")
                    ),
                    None,
                )
                last = project_message(
                    message,
                    conversation_id=item["id"],
                    contact_id=contact.get("id") or item.get("contactId"),
                    inbox=inbox,
                )
            conversations.append(
                {
                    "conversationId": item["id"],
                    "contactId": contact.get("id") or item.get("contactId"),
                    "contactName": contact.get("fullName"),
                    "lastMessage": last,
                }
            )
        return {
            "conversations": conversations,
            "nextCursor": result.get("nextCursor"),
            "truncated": bool(result.get("nextCursor")),
        }
    if name == "search_contacts":
        return {
            "contacts": [
                {
                    "id": contact["id"],
                    "name": contact.get("fullName"),
                    "conversationId": (contact.get("conversation") or {}).get("id"),
                    "inboxes": [
                        {
                            "contactInboxId": inbox["id"],
                            "inboxId": inbox["inboxId"],
                            "channel": inbox["channel"],
                            "name": (inbox.get("inbox") or {}).get("name"),
                        }
                        for inbox in contact.get("contactInboxes") or []
                    ],
                }
                for contact in result["data"]
            ],
            "truncated": len(result["data"])
            >= min(args.get("limit", args.get("perPage", 20)), 50),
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
            project_message(msg, contact_id=args.get("contact_id"))
            for msg in result["data"]
            if msg.get("messageType") != "activity"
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
