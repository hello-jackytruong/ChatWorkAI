"""Check the private credential route from AgentOS without requesting a credential."""

import http.client
import os
import sys
from urllib.parse import urlsplit

target = urlsplit(os.environ["AGENTOS_BUILDER_URL"])
secret = os.environ["AGENTOS_INTERNAL_SECRET"]
if target.scheme != "http" or not target.hostname or not secret:
    sys.exit("AgentOS callback smoke: invalid private service configuration")

for route in ("model-credential", "workspace-tools", "mcp-credential"):
    for authenticated, expected in ((False, 401), (True, 400)):
        connection = http.client.HTTPConnection(
            target.hostname, target.port, timeout=10
        )
        headers = {"Content-Type": "application/json"}
        if authenticated:
            headers["Authorization"] = f"Bearer {secret}"
        try:
            connection.request(
                "POST", f"/api/internal/agentos/{route}", body=b"{}", headers=headers
            )
            status = connection.getresponse().status
            if status != expected:
                sys.exit(
                    f"AgentOS callback {route}: expected HTTP {expected}, received {status}"
                )
        except (OSError, http.client.HTTPException):
            sys.exit(f"AgentOS callback {route}: private Builder request failed")
        finally:
            connection.close()
    print(
        f"AgentOS callback {route} verified: HTTP 401 without credentials, HTTP 400 with an authenticated empty request"
    )
