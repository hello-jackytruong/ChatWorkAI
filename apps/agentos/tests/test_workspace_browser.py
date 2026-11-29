"""Real Chromium, Javis UI, Agno and PostgreSQL; the member session and external peers are fixtures."""

import ast
import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar
from uuid import uuid4

import pytest

pytest_plugins = ["test_workspace"]

ROOT = Path(__file__).resolve().parents[3]


class BrowserPeer:
    """External provider/MCP peer. Model replies are derived from the tool payload delivered by Agno."""

    recipient_labels: ClassVar[dict[str, str]] = {
        "name": "Mai",
        "inboxName": "Support A",
    }

    def complete(self, message):
        if message["role"] == "user":
            question = json.loads(message["content"])["member_request"]
            tasks = {
                "Who just messaged?": ("list_latest_inbound_messages", {"limit": 3}),
                "Lần sau gọi là sếp nha": (
                    "save_member_preference",
                    {"statement": question},
                ),
                "Send Hello to Mai": ("search_contacts", {"query": "Mai", "limit": 3}),
            }
            if question in tasks:
                name, arguments = tasks[question]
                return {
                    "tool_calls": [
                        {
                            "id": "browser-" + name,
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": json.dumps(arguments),
                            },
                        }
                    ]
                }
        # Agno serializes Python tool return values as repr() in the OpenAI messages.
        if message["role"] == "tool" and message["content"].startswith("{"):
            data = ast.literal_eval(message["content"])
            if "messages" in data:
                (row,) = data["messages"]
                return {"content": f"{row['contactName']} wrote “{row['text']}”."}
            if "contacts" in data:
                return {
                    "content": "Choose an inbox: "
                    + " or ".join(
                        entry["inboxes"][0]["name"] for entry in data["contacts"]
                    )
                }
        return None

    def tool_result(self, call):
        if call["name"] == "analytics_latest_inbound_messages":
            assert call["arguments"]["limit"] == 3
            events = [
                (
                    "34",
                    "outgoing",
                    "Thanks, our agent will check.",
                    "2026-11-29T10:05:00Z",
                ),
                ("33", "incoming", "Do you have blue shoes?", "2026-11-29T10:00:00Z"),
            ]
            messages = [
                {
                    "messageId": mid,
                    "conversationId": "23",
                    "contactId": "31",
                    "contactInboxId": "33",
                    "inboxId": "44",
                    "channel": "zaloAccount",
                    "contactName": "Mai",
                    "senderType": "contact",
                    "direction": direction,
                    "createdAt": at,
                    "text": text,
                    "recalled": False,
                    "hidden": False,
                }
                for mid, direction, text, at in events
                if direction == "incoming"
            ]
            return {
                "timezone": "UTC",
                "messages": messages,
                "truncated": False,
                "nextCursor": None,
            }
        if call["name"] == "contacts_list":
            assert call["arguments"]["keyword"] == "Mai"
            return {
                "data": [
                    {
                        "id": contact,
                        "fullName": "Mai",
                        "conversation": {"id": conv},
                        "contactInboxes": [
                            {
                                "id": ci,
                                "inboxId": inbox,
                                "channel": "zaloAccount",
                                "inbox": {"name": name},
                            }
                        ],
                    }
                    for contact, conv, ci, inbox, name in [
                        ("31", "23", "33", "44", "Support A"),
                        ("32", "24", "34", "45", "Support B"),
                    ]
                ]
            }
        return None


@pytest.mark.parametrize("workspace", [BrowserPeer()], indirect=True)
@pytest.mark.skipif(
    not os.getenv("AGENTOS_TEST_BROWSER"), reason="Run tests/workspace-browser.sh"
)
def test_member_remembers_corrects_and_forgets_in_chromium(workspace, tmp_path):
    assert shutil.which("agent-browser"), "Install agent-browser and headless Chromium"
    subprocess.run(
        [
            "node",
            ROOT / "apps/builder/__tests__/fixtures/build-javis-browser.mjs",
            tmp_path,
        ],
        check=True,
        timeout=90,
    )
    client, scope, requests, calls, _ = workspace
    owner = {key: scope[key] for key in ("workspace_id", "user_id")}
    session = "javis-browser-" + uuid4().hex[:10]

    def browser(*args):
        result = subprocess.run(
            ["agent-browser", "--session", session, *args],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
            env=os.environ | {"AGENT_BROWSER_DEFAULT_TIMEOUT": "12000"},
        )
        assert result.returncode == 0, f"{args}: {result.stdout} {result.stderr}"
        return result.stdout

    def click(role, name):
        browser("find", "role", role, "click", "--name", name, "--exact")

    def send(message, expected):
        browser("find", "label", "Ask Javis about your workspace", "fill", message)
        click("button", "Send question")
        browser("wait", "--text", expected)

    with client() as runtime:

        class Handler(BaseHTTPRequestHandler):
            def respond(self, payload, content_type, status=200):
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):
                pass

            def do_GET(self):
                if self.path in ("/app.js", "/app.css"):
                    media = (
                        "text/javascript" if self.path.endswith(".js") else "text/css"
                    )
                    self.respond((tmp_path / self.path[1:]).read_bytes(), media)
                else:
                    self.respond(
                        b'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css">'
                        b"<script>window.testErrors=[];window.onerror=(msg,url,line,col,e)=>testErrors.push([msg,e?.stack]);</script>"
                        b'<main id="app" class="flex h-dvh flex-col"></main><script defer src="/app.js"></script>',
                        "text/html",
                    )

            def do_POST(self):
                if (
                    self.path != "/workspace"
                    or self.headers.get("Origin")
                    != f"http://127.0.0.1:{self.server.server_port}"
                ):
                    self.send_error(403)
                    return
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 8192:
                    self.send_error(413)
                    return
                body = json.loads(self.rfile.read(size))
                action = body["action"]
                if action not in {
                    "list",
                    "chat",
                    "history",
                    "memory",
                    "edit-memory",
                    "forget-memory",
                    "approve-send",
                }:
                    self.send_error(404)
                    return
                scoped = dict(owner)
                for source, target in [
                    ("executionMode", "execution_mode"),
                    ("memoryId", "memory_id"),
                    ("threadId", "thread_id"),
                    ("sourceTurnId", "source_turn_id"),
                    ("requestId", "request_id"),
                    ("message", "message"),
                    ("value", "value"),
                ]:
                    if source in body:
                        scoped[target] = body[source]
                if action == "chat":
                    scoped.update(
                        agent_id=body.get("agentId", scope["agent_id"]),
                        model_id="offline",
                        mcp_groups=["read", "send"],
                    )
                if action == "approve-send":
                    decision = owner | {
                        "thread_id": body["threadId"],
                        "turn_id": body["turnId"],
                        "step_id": body["stepId"],
                    }
                    claim = runtime.post("/workspace/claim-write", json=decision)
                    claim.raise_for_status()
                    assert claim.json()["arguments"]["text"] == "Hello"
                    # The channel boundary is simulated; reconciliation goes through
                    # AgentOS's persisted command and the fixture's matching ACK.
                    runtime.post(
                        "/workspace/settle-write", json=decision | {"status": "queued"}
                    ).raise_for_status()
                    self.respond(b'{"status":"queued"}', "application/json")
                    return
                response = runtime.post("/workspace/" + action, json=scoped)
                data = response.json()
                if action == "list" and response.is_success:
                    data.update(
                        agents=[
                            {
                                "id": scope["agent_id"],
                                "name": "Support",
                                "javisModel": "offline",
                            },
                            {"id": "52", "name": "Sales", "javisModel": "offline"},
                        ],
                        defaultAgentId=scope["agent_id"],
                    )
                self.respond(
                    json.dumps(data).encode(), "application/json", response.status_code
                )

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                browser("open", f"http://127.0.0.1:{server.server_port}/")
                browser("wait", "textarea")
                browser("wait", '[role="switch"][aria-checked="false"]')
                click("switch", "Full access")
                browser("wait", '[role="switch"][aria-checked="true"]')
                browser("select", "select", "52")
                browser("wait", '[role="switch"][aria-checked="false"]')
                browser("select", "select", scope["agent_id"])
                click("switch", "Full access")
                send("workspace count", "There are 42 contacts.")
                browser(
                    "wait",
                    "--fn",
                    "document.querySelector('article')?.textContent.includes('Full access')",
                )
                assert (
                    runtime.post(
                        "/workspace/history",
                        json=owner
                        | {
                            "thread_id": runtime.post(
                                "/workspace/list", json=owner
                            ).json()["threads"][0]["id"]
                        },
                    ).json()["turns"][0]["execution_mode"]
                    == "full"
                )
                assert calls[0]["name"] == "analytics_unique_contact_profiles_count"
                send("Who just messaged?", "Mai wrote “Do you have blue shoes?”")
                browser("find", "last", "article details summary", "click")
                browser("wait", 'article a[href="/space/11/inbox?conversationId=23"]')
                browser("wait", "--text", "#33")
                assert "Thanks, our agent will check." not in browser(
                    "get", "text", "article:last-of-type"
                )
                click("tab", "Memory")
                browser("wait", "--text", "No saved preferences yet.")
                send("Lần sau gọi là sếp nha", "Preference saved.")
                browser("wait", "--text", "Lần sau gọi là sếp nha")
                click("link", "Source message")
                browser("wait", "--url", "**?thread=**&turn=**")
                browser("wait", "--text", "Preference saved.")
                browser("wait", '[role="switch"][aria-checked="false"]')
                click("switch", "Full access")
                click("button", "New chat")
                browser("wait", '[role="switch"][aria-checked="false"]')
                send(
                    "What is my preference?",
                    "Preference from context: Lần sau gọi là sếp nha",
                )
                click("tab", "Memory")
                browser("wait", "[role=tabpanel] time")
                click("button", "Edit")
                browser(
                    "find",
                    "role",
                    "textbox",
                    "fill",
                    "gọi tôi là chị",
                    "--name",
                    "Memory",
                    "--exact",
                )
                click("button", "Save")
                browser("wait", "--text", "gọi tôi là chị")
                browser(
                    "wait",
                    "--fn",
                    "!document.querySelector('[role=tabpanel] textarea')",
                )
                browser("reload")
                browser("wait", "[role=tab]")
                click("tab", "Memory")
                browser("wait", "--text", "gọi tôi là chị")
                click("tab", "Chats")
                click("button", "New chat")
                send(
                    "What is my preference?", "Preference from context: gọi tôi là chị"
                )
                click("tab", "Memory")
                browser("wait", "[role=tabpanel] time")
                click("button", "Delete")
                browser(
                    "wait", "--fn", "!document.querySelector('[role=tabpanel] time')"
                )
                browser("wait", "--text", "No saved preferences yet.")
                click("tab", "Chats")
                click("button", "New chat")
                send("What is my preference?", "No saved preference.")
                click("button", "New chat")
                send("Send Hello to Mai", "Choose an inbox: Support A or Support B")
                assert not any(call["name"] == "messages_create" for call in calls)
                send("Use Support A and send hello", "Approve and send")
                browser("wait", "--text", "Mai #31 · Support A")
                click("button", "Approve and send")
                browser(
                    "wait",
                    "--fn",
                    "Array.from(document.querySelectorAll('article [role=status]')).some(e => e.textContent === 'Sent')",
                )
                browser("reload")
                browser("wait", "--text", "Mai #31 · Support A")
                assert [call["name"] for call in calls].count("messages_create") == 1
            except Exception:
                print(
                    "Fixture MCP calls",
                    calls,
                    "last provider message",
                    requests[-1]["messages"][-1] if requests else None,
                )
                print(
                    browser("errors"),
                    browser("console"),
                    browser("eval", "JSON.stringify(window.testErrors)"),
                    browser("snapshot"),
                )
                raise
            finally:
                try:
                    browser("close")
                finally:
                    server.shutdown()
                    thread.join(timeout=5)
