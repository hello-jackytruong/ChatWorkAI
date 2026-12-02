"""Exercise image promotion with real Git trees and isolated API responses."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

RESOLVER = Path(__file__).with_name("resolve-ci-image.sh").resolve()
WORKFLOW = ".github/workflows/crm-production.yml"
DIGEST = "sha256:" + "a" * 64
PACKAGE = "ghcr.io/example/crm/zalocrm"

TRANSPORT = """#!/usr/bin/env python3
import json, pathlib, subprocess, sys

state = json.loads(pathlib.Path("fixture.json").read_text())
tool = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
with pathlib.Path("requests.log").open("a") as log:
    log.write(json.dumps([tool, *args]) + "\\n")

if tool == "docker":
    image = args[-1]
    if args[2] == "create":
        sys.exit(int(state["promotion_error"]))
    if state["missing_image"] and ":pr-" in image:
        sys.exit(1)
    if args[4] == "{{json .Image}}":
        print(json.dumps({"os": "linux", "architecture": state["architecture"], "config": {
            "Labels": {"org.opencontainers.image.revision": state["source"]},
        }}))
    else:
        print(state["release_digest"] if ":sha-" in image else state["digest"])
    sys.exit(0)

if args[:2] == ["attestation", "verify"]:
    sys.exit(int(not state["signed"]))

endpoint = next(arg for arg in args if arg.startswith("repos/"))
repo = {"id": 42}
if endpoint.endswith("/pulls"):
    data = [{"number": 8, "merged_at": "2026-12-02T00:00:00Z", "merge_commit_sha": state["target"],
             "base": {"ref": "crm", "repo": repo},
             "head": {"sha": state["head"], "repo": {"id": state["head_repo"]}}}]
elif "/contents/" in endpoint:
    file = endpoint.split("/contents/")[1]
    ref = next(arg.split("=")[1] for arg in args if arg.startswith("ref="))
    data = {"sha": subprocess.check_output(["git", "rev-parse", f"{ref}:{file}"], text=True).strip()}
elif "/git/commits/" in endpoint:
    commit = endpoint.split("/")[-1]
    tree, *parents = subprocess.check_output(
        ["git", "show", "-s", "--format=%T %P", commit], text=True,
    ).split()
    data = {"tree": {"sha": tree}, "parents": [{"sha": parent} for parent in parents]}
elif "/actions/workflows/" in endpoint:
    data = {"workflow_runs": [{
        "id": 19, "run_attempt": 2, "event": "pull_request", "status": "completed",
        "conclusion": state["conclusion"], "path": ".github/workflows/crm-production.yml",
        "workflow_id": 17, "head_sha": state["head"], "repository": repo, "head_repository": repo,
    }]}
else:
    data = {"workflow_id": 17}

sys.exit(subprocess.run(
    ["jq", "-r", args[args.index("--jq") + 1]], input=json.dumps(data), text=True,
).returncode)
"""


class ResolveImageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q", "-b", "crm")
        self.git("config", "user.name", "CI Test")
        self.git("config", "user.email", "ci@example.test")
        self.git("config", "commit.gpgsign", "false")
        self.script = "crm/scripts/deployment/resolve-ci-image.sh"
        self.write(self.script, RESOLVER.read_text())
        self.write(WORKFLOW, "name: CRM\n")
        self.write("crm/base.txt", "original CRM content\n")
        self.base = self.commit("Base")
        self.git("switch", "-q", "-c", "proposal")
        self.write("crm/feature.txt", "PR content\n")
        self.head = self.commit("PR head")
        self.source = self.git("commit-tree", f"{self.head}^{{tree}}",
                               "-p", self.base, "-p", self.head, "-m", "CI test merge")
        self.git("switch", "-q", "crm")

        bin_dir = self.repo / "bin"
        self.write("bin/gh", TRANSPORT)
        (bin_dir / "gh").chmod(0o755)
        (bin_dir / "docker").symlink_to("gh")
        self.execution = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}",
                              GITHUB_REPOSITORY="example/crm", GITHUB_REPOSITORY_ID="42",
                              GITHUB_RUN_ID="20")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, text=True).strip()

    def write(self, name, content):
        file = self.repo / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)

    def commit(self, message):
        self.git("add", "crm", ".github")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD")

    def merge(self):
        before = self.git("rev-parse", "HEAD")
        self.git("merge", "--no-ff", "-qm", "Merge PR #8 into CRM", self.head)
        return before

    def verify(self, before, **changes):
        target = self.git("rev-parse", "HEAD")
        fixture = dict(target=target, head=self.head, source=self.source, head_repo=42,
                       conclusion="success", missing_image=False, signed=True, architecture="amd64",
                       promotion_error=False, digest=DIGEST, release_digest=DIGEST)
        fixture.update(changes)
        self.write("fixture.json", json.dumps(fixture))
        self.write("requests.log", "")
        return subprocess.run(["bash", self.script, before], cwd=self.repo,
                              env=dict(self.execution, GITHUB_SHA=target), text=True, capture_output=True)

    def requests(self):
        return [json.loads(line) for line in (self.repo / "requests.log").read_text().splitlines()]

    def assert_fallback(self, before, **changes):
        result = self.verify(before, **changes)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertFalse(any(row[:4] == ["docker", "buildx", "imagetools", "create"]
                             for row in self.requests()))

    def test_equal_trees_with_different_shas_promote_exact_digest(self):
        before = self.merge()
        target = self.git("rev-parse", "HEAD")
        self.assertNotEqual(self.source, target)
        result = self.verify(before)
        self.assertEqual(result.returncode, 0, result.stderr)
        image = f"{PACKAGE}@{DIGEST}"
        self.assertEqual(result.stdout.strip(), image)
        attestation = next(row for row in self.requests() if row[:2] == ["gh", "attestation"])
        self.assertEqual(attestation[3], f"oci://{image}")
        for option, value in (
            ("--source-digest", self.source),
            ("--signer-digest", self.source),
            ("--source-ref", "refs/pull/8/merge"),
            ("--cert-identity", "https://github.com/example/crm/" + WORKFLOW + "@refs/pull/8/merge"),
        ):
            self.assertEqual(attestation[attestation.index(option) + 1], value)
        self.assertIn("--deny-self-hosted-runners", attestation)
        self.assertIn(["docker", "buildx", "imagetools", "create", "--prefer-index=false",
                       "--tag", f"{PACKAGE}:sha-{target}", image], self.requests())

    def test_stale_pr_missing_base_changes_falls_back(self):
        self.write("crm/base.txt", "new CRM code added while CI ran\n")
        self.commit("CRM advanced")
        before = self.merge()
        self.assertNotEqual(self.git("rev-parse", f"{self.source}^{{tree}}"),
                            self.git("rev-parse", "HEAD^{tree}"))
        self.assert_fallback(before)

    def test_old_pr_head_can_reuse_an_image_built_with_the_new_base(self):
        self.write("crm/base.txt", "new CRM code included in the PR test merge\n")
        self.commit("CRM advanced")
        before = self.merge()
        self.source = self.git("commit-tree", "HEAD^{tree}", "-p", before, "-p", self.head,
                               "-m", "CI tested the updated base")
        result = self.verify(before)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), f"{PACKAGE}@{DIGEST}")

    def test_checkout_of_pr_head_alone_falls_back_even_if_tree_matches(self):
        self.assert_fallback(self.merge(), source=self.head)

    def test_workflow_or_resolver_transition_falls_back(self):
        for file in (WORKFLOW, self.script):
            with self.subTest(file=file):
                self.git("switch", "-q", "--detach", self.base)
                self.write(file, (self.repo / file).read_text() + "\n# Workflow change\n")
                changed_base = self.commit("Change verification inputs")
                self.merge()
                self.source = self.git("commit-tree", "HEAD^{tree}", "-p", changed_base,
                                       "-p", self.head, "-m", "CI test merge with changed inputs")
                self.assert_fallback(self.base)

    def test_invalid_candidate_falls_back(self):
        before = self.merge()
        for change in ({"head_repo": 73}, {"conclusion": "failure"}, {"missing_image": True},
                       {"signed": False}, {"architecture": "arm64"}):
            with self.subTest(change=change):
                self.assert_fallback(before, **change)

    def test_registry_alias_failure_cannot_return_a_digest(self):
        before = self.merge()
        for change in ({"promotion_error": True}, {"release_digest": "sha256:" + "b" * 64}):
            with self.subTest(change=change):
                result = self.verify(before, **change)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
