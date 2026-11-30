"""Validate resolved Compose settings without reporting credential values."""

import hashlib
import json
import re
import sys
from urllib.parse import urlsplit

services = json.load(sys.stdin)["services"]
app = services["app"]
env = app["environment"]
database = services["db"]["environment"]


def require(condition, message):
    if not condition:
        sys.exit(message)


def value(name):
    return env.get(name) or ""


url = urlsplit(value("APP_URL"))
host = url.hostname or ""
labels = host.split(".")
require(
    url.scheme == "https"
    and url.netloc == host
    and url.path in ("", "/")
    and not url.query
    and not url.fragment
    and len(host) <= 200
    and len(labels) >= 2
    and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels),
    "APP_URL must be a public HTTPS hostname without a port or path.",
)
port = int(app["ports"][0]["published"])
require(1024 <= port <= 65535, "CRM_APP_PORT must be between 1024 and 65535.")
require(port not in (1999, 3123), "CRM_APP_PORT is reserved by ChatWorkAI.")
require(len(value("JWT_SECRET")) >= 32, "JWT_SECRET must contain at least 32 characters.")
require(re.fullmatch("[a-fA-F0-9]{64}", value("ENCRYPTION_KEY")), "ENCRYPTION_KEY must contain 64 hex characters.")
require(re.fullmatch(r"[a-zA-Z0-9._~-]{24,}", database["POSTGRES_PASSWORD"]), "DB_PASSWORD must be a strong URL-safe value.")
for key in ("POSTGRES_USER", "POSTGRES_DB"):
    require(re.fullmatch(r"[a-zA-Z0-9_]+", database[key]), f"{key} must be an SQL identifier.")
manage_nginx = (value("CRM_MANAGE_NGINX") or "true").lower()
require(manage_nginx in ("true", "false"), "CRM_MANAGE_NGINX must be true or false.")
email = value("CRM_ACME_EMAIL")
require(manage_nginx == "false" or re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email), "Set CRM_ACME_EMAIL for automatic HTTPS.")

# Reject changes that would disconnect the existing database or make saved tokens unreadable.
identity = json.dumps([database[key] for key in ("POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD")] + [value("ENCRYPTION_KEY")])
print(host, port, hashlib.sha256(identity.encode()).hexdigest(), manage_nginx, email, sep="\n")
