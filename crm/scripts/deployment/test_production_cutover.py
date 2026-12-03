"""Exercise the production script with isolated release files and a recording Compose transport."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("production.sh").resolve()
OLD = "a" * 40 + "-1-1"
NEW = "b" * 40 + "-2-1"
IMAGE = "ghcr.io/test/repo/zalocrm@sha256:" + "a" * 64

DOCKER = """#!/usr/bin/env python3
import os, sys
from pathlib import Path
base = Path(os.environ['HOME'])
args = sys.argv[1:]
if 'compose' not in args:
    sys.exit(0)
directory = Path(args[args.index('--project-directory') + 1]).name
args = args[args.index('-f') + 2:]
cmd = ' '.join(args)
with (base / 'calls').open('a') as out:
    print(directory, cmd, file=out)
if cmd.startswith('config'):
    print('{}')
elif cmd.startswith('ps ') and (base/'existing-app').exists():
    print('existing-container-id')
elif 'pg_dump' in cmd:
    print('fixture dump')
elif 'psql' in cmd:
    if (base / 'db-unavailable').exists():
        sys.exit(1)
    query = sys.stdin.read()
    if "reply_plan->>'version'='3'" in query:
        print('t' if (base / 'ordered-plan').exists() else 'f')
    elif "action_type IN ('image_album','file')" in query:
        print('t' if (base / 'pending-media').exists() else 'f')
    elif 'attempt_id' in query:
        print('org_id,id,kind,status,attempt_id')
        print('org,operation,reply,dispatching,attempt')
        print('org,pending,reply,unknown,earlier-attempt')
    else:
        print('t' if (base / 'schema').exists() else 'f')
elif 'migrate deploy' in cmd:
    if (base / 'fail-migration').exists():
        sys.exit(1)
    (base / 'schema').touch()
elif 'deploy:smoke' in cmd and directory.startswith('b') and (base / 'fail-smoke').exists():
    sys.exit(1)
"""

@unittest.skipUnless(
    sys.platform.startswith("linux"),
    'The production host uses Linux flock and GNU mv. From the repository root run '
    'docker run --rm --network none -v "$PWD/crm/scripts/deployment:/fixture:ro" '
    'python:3.11 python -B -m unittest discover -s /fixture -p test_production_cutover.py',
)
class ProductionCutover(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.incoming = self.base / "incoming"
        self.incoming.mkdir()
        self.release_root = self.base / ".local/share/zalocrm-production"
        self.previous = self.release_root / "releases" / OLD
        self.previous.mkdir(parents=True)
        (self.release_root / "current").symlink_to(self.previous)
        (self.previous / "image").write_text(IMAGE)
        (self.previous / "route").write_text("crm.invalid:3000:false\n")
        for file in ("app.env", "github-token", "compose.production.yml", "configure-nginx.sh"):
            (self.incoming / file).write_text("")
        (self.incoming / "validate-config.py").write_text("import sys; sys.stdin.read(); print('crm.invalid\\n3000\\nidentity\\nfalse')")
        docker = self.base / "docker"
        docker.write_text(DOCKER)
        docker.chmod(0o755)

    def deploy(self, succeeds):
        result = subprocess.run(
            ["bash", str(SCRIPT), NEW, IMAGE, "test", str(self.incoming)],
            env={**os.environ, "HOME": str(self.base), "PATH": str(self.base) + ":" + os.environ['PATH']},
            text=True, capture_output=True, timeout=20,
        )
        self.assertEqual(result.returncode == 0, succeeds, result.stderr)
        return (self.base / "calls").read_text().splitlines()

    def test_failed_smoke_preserves_unresolved_media_for_a_compatible_release(self):
        (self.previous / "chatbot-action-schema-v1").touch()
        (self.base / "pending-media").touch()
        (self.base / "fail-smoke").touch()
        calls = self.deploy(False)
        self.assertFalse(any(call.startswith(OLD + " up ") for call in calls))
        self.assertTrue(any(call.startswith(NEW + " stop ") for call in calls))

    def test_failed_smoke_blocks_rollback_that_cannot_read_ordered_replies(self):
        (self.previous / "chatbot-action-schema-v1").touch()
        (self.previous / "chatbot-media-actions-v2").touch()
        (self.base / "ordered-plan").touch()
        (self.base / "fail-smoke").touch()
        calls = self.deploy(False)
        self.assertFalse(any(call.startswith(OLD + " up ") for call in calls))
        self.assertTrue(any(call.startswith(NEW + " stop ") for call in calls))

    def test_failed_smoke_allows_a_compatible_ordered_reply_release(self):
        for capability in ('chatbot-action-schema-v1', 'chatbot-media-actions-v2', 'chatbot-ordered-plans-v3'):
            (self.previous / capability).touch()
        (self.base / "ordered-plan").touch()
        (self.base / "fail-smoke").touch()
        calls = self.deploy(False)
        self.assertTrue(any(call.startswith(OLD + " up ") for call in calls))

    def test_upgrade_stops_legacy_worker_before_final_backup_and_migration(self):
        calls = self.deploy(True)
        stop = next(i for i,c in enumerate(calls) if c.startswith(OLD+" stop "))
        backup = next(i for i,c in enumerate(calls) if 'pg_dump' in c)
        migration = next(i for i,c in enumerate(calls) if 'migrate deploy' in c)
        self.assertLess(stop, backup)
        self.assertLess(backup, migration)
        self.assertTrue((self.release_root / 'current/chatbot-action-schema-v1').exists())

    def test_failure_after_cutover_keeps_both_failed_candidate_and_legacy_worker_stopped(self):
        (self.base/'fail-smoke').touch()
        calls = self.deploy(False)
        self.assertIn(NEW+' stop app', calls)
        self.assertFalse(any(c.startswith(OLD+' up ') for c in calls))

    def test_failure_before_atomic_migration_restarts_previous_compatible_schema(self):
        (self.base/'fail-migration').touch()
        calls = self.deploy(False)
        self.assertTrue(any(c.startswith(OLD+' up ') for c in calls))

    def test_retry_keeps_legacy_worker_off_when_an_earlier_attempt_migrated(self):
        (self.base/'schema').touch()
        (self.base/'fail-migration').touch()
        calls = self.deploy(False)
        self.assertFalse(any(c.startswith(OLD+' up ') for c in calls))
        self.assertTrue(any(c.startswith(OLD+' stop ') for c in calls))

    def test_later_releases_keep_existing_rolling_activation_and_rollback(self):
        (self.previous/'chatbot-action-schema-v1').touch()
        (self.base/'schema').touch()
        (self.base/'fail-smoke').touch()
        calls = self.deploy(False)
        self.assertFalse(any(c.startswith(OLD+' stop ') for c in calls))
        self.assertTrue(any(c.startswith(OLD+' up ') for c in calls))

    def test_database_probe_failure_keeps_legacy_worker_stopped(self):
        (self.base/'fail-migration').touch()
        (self.base/'db-unavailable').touch()
        calls = self.deploy(False)
        self.assertFalse(any(c.startswith(OLD+' up ') for c in calls))
        self.assertIn(NEW+' stop app', calls)

    def test_fresh_install_has_no_previous_worker_to_drain(self):
        (self.release_root/'current').unlink()
        calls = self.deploy(True)
        self.assertFalse(any(' stop ' in c for c in calls))
        self.assertTrue((self.release_root/'current/chatbot-action-schema-v1').exists())

    def test_cutover_inventories_unsettled_attempts_before_migration(self):
        calls = self.deploy(True)
        inventory = self.release_root / "current/chatbot-unresolved-before-migration.csv"
        self.assertEqual(inventory.read_text().splitlines(), [
            "org_id,id,kind,status,attempt_id",
            "org,operation,reply,dispatching,attempt",
            "org,pending,reply,unknown,earlier-attempt",
        ])
        self.assertEqual(inventory.stat().st_mode & 0o777, 0o600)
        stopped = next(i for i,c in enumerate(calls) if c.startswith(OLD+" stop "))
        sampled = next(i for i,c in enumerate(calls) if "psql" in c)
        backup = next(i for i,c in enumerate(calls) if "pg_dump" in c)
        self.assertLess(stopped, sampled)
        self.assertLess(sampled, backup)

    def test_interrupted_first_deploy_stops_an_existing_app_without_a_current_pointer(self):
        (self.release_root/'current').unlink()
        (self.base/'existing-app').touch()
        calls = self.deploy(True)
        self.assertTrue(any(c.startswith(NEW+' stop ') for c in calls))
        self.assertTrue((self.release_root/'current/chatbot-unresolved-before-migration.csv').is_file())
