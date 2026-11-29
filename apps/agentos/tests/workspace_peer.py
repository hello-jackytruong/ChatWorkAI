"""Launch the real workspace runtime with a loopback-only model and API peer."""

import os
import socket

import uvicorn
from pilot import from_environment

if __name__ == "__main__":
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(128)
        app = from_environment(provider_url=os.environ["AGENTOS_BUILDER_URL"] + "/v1")
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False))
        print(f"workspace_port={listener.getsockname()[1]}", flush=True)
        server.run(sockets=[listener])
