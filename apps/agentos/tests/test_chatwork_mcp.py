import asyncio
import json

import httpx
import pytest
from chatwork_mcp import ChatWorkMcp, McpProtocolError


def test_authenticated_streamable_http_calls_existing_mcp_and_closes_session():
    received = []

    def host(request):
        if request.url.host == "builder":
            assert request.url.path == "/api/internal/agentos/mcp-credential"
            assert request.headers["authorization"] == "Bearer runtime-fixture"
            assert json.loads(request.content) == {
                "workspace_id": "11",
                "user_id": "member",
                "agent_id": "23",
                "run_id": "00000000-0000-4000-8000-000000000003",
                "access": "read",
            }
            return httpx.Response(200, json={"access_token": "grant-fixture"})
        assert request.url.host == "mcp"
        assert request.headers["authorization"] == "Bearer grant-fixture"
        assert request.headers["x-workspace-id"] == "11"
        assert request.url.path == "/mcp/messages"
        if request.method == "DELETE":
            assert request.headers["mcp-session-id"] == "session-fixture"
            received.append("DELETE")
            return httpx.Response(200)
        payload = json.loads(request.content)
        received.append(payload["method"])
        method = payload["method"]
        if method == "initialize":
            assert "mcp-session-id" not in request.headers
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {"protocolVersion": "2025-11-25"},
                },
                headers={"mcp-session-id": "session-fixture"},
            )
        assert request.headers["mcp-session-id"] == "session-fixture"
        assert request.headers["mcp-protocol-version"] == "2025-11-25"
        if method == "notifications/initialized":
            return httpx.Response(202)
        assert payload["params"] == {
            "name": "call_tool",
            "arguments": {
                "name": "analytics_unique_contact_profiles_count",
                "arguments": {},
            },
        }
        event = {
            "jsonrpc": "2.0",
            "id": payload["id"],
            "result": {
                "content": [{"type": "text", "text": '{"count": 42}'}],
            },
        }
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=f": keepalive\r\n\r\nevent: message\r\ndata: {json.dumps(event)}\r\n\r\n".encode(),
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(host)) as client:
            mcp = ChatWorkMcp(
                client,
                "http://builder:3000",
                "http://mcp:3333/mcp/messages",
                "runtime-fixture",
                {"workspace_id": "11", "user_id": "member", "agent_id": "23"},
                "00000000-0000-4000-8000-000000000003",
            )
            result = await mcp.call("analytics_unique_contact_profiles_count", {})
            assert result == (False, {"count": 42})

    asyncio.run(run())
    assert received == [
        "initialize",
        "notifications/initialized",
        "tools/call",
        "DELETE",
    ]


def test_a_denied_delegation_never_reaches_mcp():
    def host(request):
        assert request.url.host == "builder"
        return httpx.Response(404, text="private error")

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(host)) as client:
            mcp = ChatWorkMcp(
                client,
                "http://builder:3000",
                "http://mcp:3333/mcp/messages",
                "runtime-fixture",
                {"workspace_id": "11"},
                "run-fixture",
            )
            with pytest.raises(McpProtocolError) as error:
                await mcp.call("tags_list", {})
            assert "private error" not in str(error.value)

    asyncio.run(run())
