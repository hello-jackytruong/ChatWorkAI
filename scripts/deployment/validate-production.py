"""Validate Compose's parsed environment without executing dotenv or logging secrets."""
import json
import re
import sys
from urllib.parse import urlparse

config = json.load(sys.stdin)
env = config["services"]["builder"]["environment"]


def require(condition, message):
    if not condition:
        sys.exit(message)


for key in ("BETTER_AUTH_SECRET", "REALTIME_BROADCAST_SECRET", "JAVASCRIPT_EXECUTOR_TOKEN"):
    value = env.get(key, "")
    require(len(value) >= 32 and not re.search(r"change.me|replace|placeholder", value, re.I), f"Configure a strong {key}")
require(bool(re.fullmatch(r"[a-fA-F0-9]{64}", env.get("ENCRYPTION_KEY", ""))), "ENCRYPTION_KEY must be 64 hex characters")
endpoint = urlparse(env["S3_ENDPOINT"])
require(endpoint.scheme == "https" and bool(re.fullmatch(r"[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com", endpoint.hostname or "")), "S3_ENDPOINT must be an R2 HTTPS S3 endpoint")
require(env["S3_REGION"] == "auto", "R2 region must be auto")
for key in ("APP_URL", "NEXT_PUBLIC_STORAGE_URL"):
    url = urlparse(env[key])
    require(url.scheme == "https" and bool(url.hostname) and not url.username, f"{key} must use HTTPS")
require("r2.cloudflarestorage.com" not in env["NEXT_PUBLIC_STORAGE_URL"], "Public storage must use the prefix-restricted reader, not the S3 API")
require(urlparse(env["DATABASE_URL"]).hostname == "postgres", "DATABASE_URL must target the Compose postgres service")
require(len(config["services"]["postgres"]["environment"]["POSTGRES_PASSWORD"]) >= 24, "POSTGRES_PASSWORD must have at least 24 characters")

workspaces = env.get("AGENTOS_WORKSPACE_IDS", "")
if workspaces:
    require(all(re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value.strip()) for value in workspaces.split(",")),
            "AGENTOS_WORKSPACE_IDS must contain comma-separated workspace IDs")
    service = config["services"].get("agentos", {})
    runtime = service.get("environment", {})
    require(bool(runtime) and not service.get("ports"), "AgentOS must run as a private Compose service")
    require(runtime.get("AGENTOS_DB_HOST") == "postgres", "AgentOS must use the Compose postgres service")
    postgres = config["services"]["postgres"]["environment"]
    require(all(postgres.get(key) != "chatwork_agentos" for key in ("POSTGRES_USER", "POSTGRES_DB")),
            "AgentOS needs a dedicated database and role")
    require(bool(re.fullmatch(r"[a-zA-Z0-9._~-]{32,128}", runtime.get("AGENTOS_DB_PASSWORD", ""))),
            "Private AgentOS database credential is missing or malformed")
    secret = runtime.get("AGENTOS_INTERNAL_SECRET", "")
    require(len(secret) >= 32 and secret == env.get("AGENTOS_INTERNAL_SECRET"),
            "Builder and AgentOS must share the derived service credential")
    require(runtime.get("AGENTOS_BUILDER_URL") == "http://builder:3000", "AgentOS must call the private Builder service")
