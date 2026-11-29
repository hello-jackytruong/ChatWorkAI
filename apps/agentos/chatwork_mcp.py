"""Read and preview operations via ChatWork's Streamable HTTP MCP server."""

import json
import re
from contextlib import suppress

import httpx

MCP_PROTOCOL = "2025-11-25"
RESPONSE_LIMIT = 256_000
EVENT_SEPARATOR = re.compile(rb"\r?\n\r?\n")
TOOL_HTTP_ERROR = re.compile(r"^Error ([45][0-9]{2}):")


class McpProtocolError(Exception):
    """An unavailable or malformed ChatWork MCP response."""


def classify_tool_error(text):
    # Tool error bodies may contain customer data or upstream credentials.
    if match := TOOL_HTTP_ERROR.match(text):
        status = int(match[1])
        diagnostic = {"code": "builder_http_error", "http_status": status}
        if status not in (400, 422):
            return diagnostic
        try:
            body = json.loads(text[match.end() :])
        except ValueError:
            return diagnostic
        if not isinstance(body, dict):
            return diagnostic
        if (
            body.get("code") == "validation"
            and body.get("message") == "Invalid cursor for this message query."
        ):
            return {"code": "invalid_cursor", "http_status": status, "field": "cursor"}
        if body.get("code") == "invalidRequestData":
            diagnostic["code"] = "invalid_arguments"
            details = body.get("data")
            issues = details.get("issues") if isinstance(details, dict) else details
            if isinstance(issues, list) and issues and isinstance(issues[0], dict):
                path = issues[0].get("path")
                if (
                    isinstance(path, list)
                    and path
                    and path[-1]
                    in (
                        "from",
                        "to",
                        "limit",
                        "cursor",
                        "conversationId",
                        "contactId",
                        "messageId",
                        "createdAt",
                        "identifier",
                    )
                ):
                    diagnostic["field"] = path[-1]
        return diagnostic
    if text.startswith("Unknown tool:"):
        return {"code": "tool_not_found"}
    if text.startswith("Request failed:"):
        return {"code": "builder_connection_failed"}
    if text.startswith("Request timed out"):
        return {"code": "builder_timeout"}
    return {"code": "mcp_tool_error"}


async def read_rpc(response, expected_id):
    if response.status_code != 200:
        raise McpProtocolError(f"ChatWork MCP HTTP {response.status_code}")
    media_type = response.headers.get("content-type", "").split(";")[0].strip()
    if media_type not in {"application/json", "text/event-stream"}:
        raise McpProtocolError("Unexpected ChatWork MCP content type")
    buffer = bytearray()
    size = 0
    try:
        async for chunk in response.aiter_bytes():
            size += len(chunk)
            if size > RESPONSE_LIMIT:
                raise McpProtocolError("ChatWork MCP response exceeded its size limit")
            buffer.extend(chunk)
            if media_type == "application/json":
                continue
            while separator := EVENT_SEPARATOR.search(buffer):
                event = buffer[: separator.start()]
                del buffer[: separator.end()]
                data = [
                    line[5:].lstrip(b" ")
                    for line in event.splitlines()
                    if line.startswith(b"data:")
                ]
                if data:
                    message = json.loads(b"\n".join(data))
                    if isinstance(message, dict) and message.get("id") == expected_id:
                        return require_result(message, expected_id)
        if media_type == "application/json":
            return require_result(json.loads(buffer), expected_id)
    except (ValueError, UnicodeError):
        raise McpProtocolError("Invalid ChatWork MCP JSON response") from None
    raise McpProtocolError("Missing ChatWork MCP response")


def require_result(message, expected_id):
    if not (
        isinstance(message, dict)
        and message.get("jsonrpc") == "2.0"
        and message.get("id") == expected_id
        and isinstance(message.get("result"), dict)
    ):
        raise McpProtocolError("ChatWork MCP request failed")
    return message["result"]


class ChatWorkMcp:
    def __init__(self, client, builder_url, mcp_url, secret, scope, turn_id):
        self.client = client
        self.builder_url = builder_url
        self.mcp_url = mcp_url
        self.secret = secret
        self.scope = scope
        self.turn_id = turn_id

    async def grant(self):
        response = await self.client.post(
            self.builder_url.rstrip("/") + "/api/internal/agentos/mcp-credential",
            headers={"Authorization": f"Bearer {self.secret}"},
            json=self.scope | {"run_id": self.turn_id, "access": "read"},
        )
        if response.status_code != 200:
            raise McpProtocolError(
                f"ChatWork denied tool delegation (HTTP {response.status_code})"
            )
        try:
            token = response.json()["access_token"]
        except (ValueError, TypeError, KeyError):
            raise McpProtocolError(
                "ChatWork did not provide a tool credential"
            ) from None
        if not isinstance(token, str) or not token:
            raise McpProtocolError("ChatWork did not provide a tool credential")
        return token

    async def call(self, name, arguments):
        return await self._rpc("call_tool", {"name": name, "arguments": arguments})

    async def search(self, query, allowed_names):
        return await self._rpc(
            "search_tools",
            {"query": query, "limit": 20, "candidateNames": sorted(allowed_names)},
        )

    async def _rpc(self, tool, arguments):
        # A session belongs to this one delegation and is always closed. No
        # credentials or session IDs are serialized into AgentOS runs.
        headers = {
            "Authorization": f"Bearer {await self.grant()}",
            "X-Workspace-Id": self.scope["workspace_id"],
            "Accept": "application/json, text/event-stream",
        }
        async with self.client.stream(
            "POST",
            self.mcp_url,
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": MCP_PROTOCOL,
                    "capabilities": {},
                    "clientInfo": {"name": "ChatWork Javis", "version": "1"},
                },
            },
        ) as response:
            negotiated = await read_rpc(response, 1)
            session_id = response.headers.get("mcp-session-id")
        protocol = negotiated.get("protocolVersion")
        if (
            not session_id
            or not isinstance(protocol, str)
            or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", protocol)
        ):
            raise McpProtocolError("ChatWork MCP did not initialize a valid session")
        headers["Mcp-Session-Id"] = session_id
        headers["Mcp-Protocol-Version"] = protocol
        try:
            notification = await self.client.post(
                self.mcp_url,
                headers=headers,
                json={"jsonrpc": "2.0", "method": "notifications/initialized"},
            )
            if notification.status_code != 202:
                raise McpProtocolError("ChatWork MCP did not accept initialization")
            async with self.client.stream(
                "POST",
                self.mcp_url,
                headers=headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": tool,
                        "arguments": arguments,
                    },
                },
            ) as response:
                result = await read_rpc(response, 2)
            payload = result.get("structuredContent")
            if payload is None:
                content = result.get("content")
                if not isinstance(content, list) or len(content) != 1:
                    raise McpProtocolError("ChatWork MCP did not return a tool result")
                item = content[0]
                if (
                    not isinstance(item, dict)
                    or item.get("type") != "text"
                    or not isinstance(item.get("text"), str)
                ):
                    raise McpProtocolError(
                        "ChatWork MCP did not return a JSON tool result"
                    )
                try:
                    payload = json.loads(item["text"])
                except ValueError:
                    # Existing MCP returns plain text for tool errors.
                    if not result.get("isError"):
                        raise McpProtocolError(
                            "ChatWork MCP did not return JSON"
                        ) from None
                    payload = classify_tool_error(item["text"])
            return bool(result.get("isError")), payload
        finally:
            # Transport cleanup must not replace a successful tool outcome.
            with suppress(httpx.HTTPError):
                await self.client.delete(self.mcp_url, headers=headers, timeout=2)
