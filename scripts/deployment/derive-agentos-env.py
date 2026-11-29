"""Write release-scoped Compose interpolation values without logging secrets."""
import hashlib
import hmac
import json
import os
import sys

try:
    services = json.load(sys.stdin)["services"]
    # POSTGRES_PASSWORD is the original credential. DATABASE_URL may contain
    # percent-encoded characters or refer to a different application user.
    db = services["postgres"]["environment"]["POSTGRES_PASSWORD"]
    auth = services["builder"]["environment"]["BETTER_AUTH_SECRET"]
    if not db or not auth:
        raise ValueError
    values = {
        "CHATWORK_DERIVED_AGENTOS_DB_PASSWORD": (db, b"chatworkai/agentos/database-password/v1"),
        "CHATWORK_DERIVED_AGENTOS_INTERNAL_SECRET": (auth, b"chatworkai/agentos/internal-secret/v1"),
    }
    with os.fdopen(os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600), "w") as output:
        os.fchmod(output.fileno(), 0o600)
        for name, (key, purpose) in values.items():
            value = hmac.new(key.encode(), purpose, hashlib.sha256).hexdigest()
            output.write(f"{name}={value}\n")
except (OSError, KeyError, ValueError, TypeError, AttributeError):
    sys.exit("Cannot prepare private AgentOS service credentials")
