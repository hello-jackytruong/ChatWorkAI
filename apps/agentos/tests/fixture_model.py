"""Deterministic OpenAI-compatible test peer for local approval/recovery tests."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4


def completion(messages):
    after = messages[-1]["role"] == "tool"
    asks = (
        not after
        and "DRAFT_REQUEST" in json.loads(messages[-1]["content"])["member_request"]
    )
    msg = {"role": "assistant", "content": "An chọn 16h."}
    if asks or (after and "REPEAT_TOOL" in str(messages)):
        msg = {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "tool-" + uuid4().hex,
                    "type": "function",
                    "function": {
                        "name": "propose_message",
                        "arguments": json.dumps({"text": "Xác nhận lịch 16h."}),
                    },
                }
            ],
        }
    return {
        "id": "probe",
        "object": "chat.completion",
        "created": 1,
        "model": "offline",
        "choices": [
            {
                "index": 0,
                "message": msg,
                "finish_reason": "tool_calls" if "tool_calls" in msg else "stop",
            }
        ],
    }


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/internal/agentos/model-credential":
            wanted = {
                "workspace_id": "11",
                "conversation_id": "23",
                "contact_inbox_id": "31",
                "agent_id": "41",
                "model_id": "gpt-4o-mini",
            }
            if (
                self.headers.get("Authorization")
                != "Bearer " + os.environ["AGENTOS_INTERNAL_SECRET"]
                or not request.get("user_id")
                or any(request.get(k) != v for k, v in wanted.items())
            ):
                self.send_error(403)
                return
            body = json.dumps({"api_key": "scoped-local-test-key"}).encode()
        elif self.path == "/v1/chat/completions":
            if (
                self.headers.get("Authorization") != "Bearer scoped-local-test-key"
                or request.get("model") != "gpt-4o-mini"
            ):
                self.send_error(401)
                return
            body = json.dumps(completion(request["messages"])).encode()
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()


# Uvicorn factory used only in the isolated Docker check. The production image
# entry point always sends provider traffic to the SDK's official OpenAI host.
def runtime():
    from pilot import from_environment

    return from_environment(provider_url="http://local-model:8080/v1")
