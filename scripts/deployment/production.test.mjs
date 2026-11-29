import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"

const UNSAFE_COMMAND = /compose.* (down|prune)/
const ROLLBACK_STOPPED = /rollback stopped before restoring older applications/i
const SDK_EVENT_STREAM = /eventStream: "([^"]+)"/
const DIGEST = /^[0-9a-f]{64}\n$/

// Exercise the Ubuntu script on both CI and macOS. Tiny command adapters
// provide the GNU command semantics missing on a developer Mac.
for (const scenario of [
  "success",
  "no-approval-env",
  "backup-failed",
  "mcp-smoke-failed",
  "activation-failed",
  "revision-mismatch",
  "migration-failed",
  "unchanged-schema",
  "env-update-same-commit",
  "env-rollback",
  "credential-change",
  "fresh-seed",
  "seed-failed",
  "activation-worker-failed",
  "activation-gateway-failed",
  "activation-drain-failed",
  "rollback",
  "rollback-backlog",
  "rollback-drain-failed",
  "rollback-probe-error",
  "rollback-stop-failed",
  "rollback-invalid-target",
]) {
  test(`host release ordering and recovery: ${scenario}`, () => {
    const root = mkdtempSync(join(tmpdir(), "chatwork-deploy-"))
    try {
      const versioned = [
        "env-update-same-commit",
        "env-rollback",
        "credential-change",
      ].includes(scenario)
      const old =
          scenario === "env-update-same-commit"
            ? `${"b".repeat(40)}-10-1`
            : "a".repeat(40),
        sha = versioned ? `${"b".repeat(40)}-20-1` : "b".repeat(40),
        digest = "c".repeat(64)
      const rollback = scenario.startsWith("rollback")
      mkdirSync(join(root, "bin"))
      const timeout = join(root, "bin/timeout")
      writeFileSync(timeout, '#!/bin/bash\nshift\nexec "$@"\n')
      chmodSync(timeout, 0o755)
      if (process.platform === "darwin") {
        const adapters = {
          stat: "import os,sys; print(oct(os.stat(sys.argv[-1]).st_mode & 0o777)[2:])",
          mv: 'import os,sys; args=[a for a in sys.argv[1:] if not a.startswith("-")]; os.replace(*args)',
          flock:
            "import fcntl,sys; fcntl.flock(int(sys.argv[-1]), fcntl.LOCK_EX | fcntl.LOCK_NB)",
        }
        for (const [name, code] of Object.entries(adapters)) {
          const path = join(root, "bin", name)
          writeFileSync(path, `#!/usr/bin/env python3\n${code}\n`)
          chmodSync(path, 0o755)
        }
      }

      mkdirSync(join(root, "state"))
      if (scenario === "unchanged-schema") {
        writeFileSync(join(root, "state/migrations.sha256"), digest)
      }
      for (const release of [old, sha]) {
        const dir = join(root, "releases", release)
        mkdirSync(join(dir, "scripts/deployment"), { recursive: true })
        writeFileSync(
          join(dir, "docker-compose.production.yml"),
          "services: {}",
        )
        writeFileSync(join(dir, "image-prefix"), "ghcr.io/owner/chatworkai")
        writeFileSync(join(dir, "migrations.sha256"), digest)
        for (const script of ["compare-production.py", "mcp-smoke.mjs"]) {
          copyFileSync(
            `scripts/deployment/${script}`,
            join(dir, "scripts/deployment", script),
          )
        }
        if (versioned) {
          writeFileSync(
            join(dir, ".env"),
            release === old ? "OLD_ENV=1\n" : "NEW_ENV=1\n",
            { mode: 0o600 },
          )
        }
        writeFileSync(
          join(dir, "scripts/deployment/validate-production.py"),
          "import sys\nsys.stdin.read()\n",
        )
      }
      writeFileSync(join(root, ".env"), "", { mode: 0o600 })
      if (!["fresh-seed", "seed-failed"].includes(scenario)) {
        symlinkSync(`releases/${rollback ? sha : old}`, join(root, "current"))
        if (rollback) {
          symlinkSync(
            `releases/${scenario === "rollback-invalid-target" ? "invalid" : old}`,
            join(root, "previous"),
          )
        }
      }
      const config = (encryptionKey) =>
        JSON.stringify({
          services: {
            builder: {
              environment: {
                INITIAL_SEED_APPROVED: ["fresh-seed", "seed-failed"].includes(
                  scenario,
                )
                  ? "true"
                  : "false",
                ENCRYPTION_KEY: encryptionKey,
                DATABASE_URL: "same-db",
              },
            },
            postgres: {
              environment: {
                POSTGRES_DB: "db",
                POSTGRES_USER: "user",
                POSTGRES_PASSWORD: "password",
              },
            },
          },
          volumes: {
            "postgres-data": { name: "db" },
            "redis-data": { name: "redis" },
          },
        })
      let probe = "echo 0"
      if (scenario === "rollback-probe-error") {
        probe = "exit 1"
      } else if (
        ["activation-drain-failed", "rollback-drain-failed"].includes(scenario)
      ) {
        probe = "echo invalid"
      } else if (scenario === "rollback-backlog") {
        probe =
          'if [[ -e "$CHATWORK_DEPLOY_ROOT/probed" ]]; then echo 0; else touch "$CHATWORK_DEPLOY_ROOT/probed"; echo 1; fi'
      }
      const docker = join(root, "bin/docker")
      writeFileSync(
        docker,
        `#!/bin/bash
set -eu
[[ "$1" != compose || -z "\${APP_URL:-}" ]] || exit 42
printf '%s %s env=%s\\n' "$CHATWORK_RELEASE_SHA" "$*" "$CHATWORK_ENV_FILE" >> "$CHATWORK_DEPLOY_ROOT/calls"
case "$*" in
  *'config --format json'*)
    if [[ "${scenario}" == credential-change && "$CHATWORK_ENV_FILE" == *"${sha}/.env" ]]; then
      printf '%s' '${config("new-key")}'
    else
      printf '%s' '${config("old-key")}'
    fi ;;
  *'image inspect'*) echo "${scenario === "revision-mismatch" ? "wrong-revision" : "$CHATWORK_RELEASE_SHA"}" ;;
  *'builder node --input-type=module'*) ${scenario === "mcp-smoke-failed" ? "exit 1" : ":"} ;;
  *'builder seed'*) ${scenario === "seed-failed" ? "exit 1" : ":"} ;;
  *'builder migrate'*) ${scenario === "migration-failed" ? "exit 1" : ":"} ;;
  *'pg_dump'*) ${scenario === "backup-failed" ? "exit 1" : "echo archive"} ;;
  *'pg_restore'*) cat >/dev/null ;;
  *'stop zalo-account-gateway'*) ${scenario === "rollback-stop-failed" ? "exit 1" : ":"} ;;
  *'redis-cli --raw XLEN zalo-account:events'*)
    ${probe} ;;
  *'up -d --no-build'*worker*) ${scenario === "activation-worker-failed" ? `[[ "$CHATWORK_RELEASE_SHA" != "${sha.slice(0, 40)}" ]]` : ":"} ;;
  *'up -d --no-build'*zalo-account-gateway*) ${["activation-gateway-failed", "activation-drain-failed"].includes(scenario) ? `[[ "$CHATWORK_RELEASE_SHA" != "${sha.slice(0, 40)}" ]]` : ":"} ;;
  *'up -d --no-build'*builder*) ${["activation-failed", "env-rollback"].includes(scenario) ? `[[ "$CHATWORK_RELEASE_SHA" != "${sha.slice(0, 40)}" ]]` : ":"} ;;
esac
`,
      )
      chmodSync(docker, 0o755)
      const result = spawnSync(
        "bash",
        [
          resolve("scripts/deployment/production.sh"),
          rollback ? "rollback" : "deploy",
          sha,
        ],
        {
          env: {
            ...process.env,
            CHATWORK_DEPLOY_ROOT: root,
            APP_URL: "https://stale-host-export.example",
            PATH: `${join(root, "bin")}:${process.env.PATH}`,
          },
          encoding: "utf8",
        },
      )
      const calls = readFileSync(join(root, "calls"), "utf8")
      assert.equal(
        result.status === 0,
        [
          "success",
          "no-approval-env",
          "unchanged-schema",
          "env-update-same-commit",
          "fresh-seed",
          "rollback",
          "rollback-backlog",
        ].includes(scenario),
        result.stderr,
      )
      if (scenario === "rollback-invalid-target") {
        assert.ok(!calls.includes("stop zalo-account-gateway"))
        assert.ok(!calls.includes("redis-cli --raw XLEN"))
        assert.ok(!calls.includes("up -d --no-build"))
      }
      if (scenario === "fresh-seed") {
        assert.ok(calls.includes("builder seed"))
        assert.ok(existsSync(join(root, "state/seeded")))
      }
      if (scenario === "seed-failed") {
        assert.ok(!existsSync(join(root, "state/seeded")))
        assert.ok(!calls.includes("up -d --no-build"))
      }
      if (scenario === "credential-change") {
        assert.ok(!calls.includes("pull "))
      }
      if (scenario === "env-update-same-commit") {
        assert.equal(readFileSync(join(root, ".env"), "utf8"), "NEW_ENV=1\n")
        assert.equal(
          readFileSync(join(root, "releases", old, ".env"), "utf8"),
          "OLD_ENV=1\n",
        )
      }
      if (scenario === "env-rollback") {
        assert.ok(calls.includes(`env=${join(root, "releases", old, ".env")}`))
        assert.equal(readFileSync(join(root, ".env"), "utf8"), "")
        assert.equal(
          readFileSync(join(root, "releases", old, ".env"), "utf8"),
          "OLD_ENV=1\n",
        )
      }
      if (scenario === "no-approval-env") {
        assert.ok(calls.includes("builder migrate"))
      }
      if (scenario === "revision-mismatch") {
        assert.ok(!calls.includes("pg_dump"))
      }
      if (scenario === "migration-failed") {
        assert.ok(!calls.includes("up -d --no-build"))
      }
      if (scenario === "unchanged-schema") {
        assert.ok(calls.includes("builder migrate"))
      }
      if (scenario === "backup-failed") {
        assert.ok(!calls.includes("builder migrate"))
      }
      const appCalls = calls
        .split("\n")
        .filter((call) => call.includes("up -d --no-build"))
      if (scenario === "success" || scenario === "activation-gateway-failed") {
        const worker = appCalls.findIndex((call) =>
          call.endsWith(`worker env=${join(root, ".env")}`),
        )
        const gateway = appCalls.findIndex((call) =>
          call.endsWith(`zalo-account-gateway env=${join(root, ".env")}`),
        )
        assert.ok(
          worker >= 0 && gateway > worker,
          "new worker must be ready before new gateway",
        )
      }
      if (
        ["activation-gateway-failed", "rollback", "rollback-backlog"].includes(
          scenario,
        )
      ) {
        const lines = calls.split("\n")
        const stop = lines.findIndex((call) =>
          call.includes("stop zalo-account-gateway"),
        )
        const probe = lines.findLastIndex((call) =>
          call.includes("redis-cli --raw XLEN zalo-account:events"),
        )
        const restored = lines.findIndex(
          (call) =>
            call.startsWith(`${old.slice(0, 40)} compose`) &&
            call.includes("up -d --no-build"),
        )
        assert.ok(
          stop >= 0 && probe > stop && restored > probe,
          "stop producer and drain before restoring any old reader",
        )
        const oldApps = appCalls.filter((call) =>
          call.startsWith(`${old.slice(0, 40)} compose`),
        )
        assert.ok(
          oldApps.findIndex((call) => call.includes("300 worker ")) <
            oldApps.findIndex((call) =>
              call.includes("300 zalo-account-gateway "),
            ),
        )
        if (scenario === "rollback-backlog") {
          assert.equal(
            lines.filter((call) => call.includes("redis-cli --raw XLEN"))
              .length,
            2,
          )
        }
      }
      if (
        [
          "activation-drain-failed",
          "rollback-drain-failed",
          "rollback-probe-error",
          "rollback-stop-failed",
        ].includes(scenario)
      ) {
        assert.ok(
          !appCalls.some((call) => call.startsWith(`${old} compose`)),
          "failed drain must not downgrade readers",
        )
        assert.match(result.stderr, ROLLBACK_STOPPED)
        assert.equal(
          execFileSync("readlink", [join(root, "current")], {
            encoding: "utf8",
          }).trim(),
          `releases/${rollback ? sha : old}`,
        )
      }
      if (
        [
          "activation-failed",
          "env-rollback",
          "activation-worker-failed",
        ].includes(scenario)
      ) {
        assert.ok(!calls.includes("stop zalo-account-gateway"))
        assert.ok(!calls.includes("redis-cli --raw XLEN"))
        assert.ok(
          appCalls.some(
            (call) =>
              call.startsWith(`${old.slice(0, 40)} compose`) &&
              call.includes("300 worker "),
          ),
        )
      }
      if (scenario === "success" || scenario === "mcp-smoke-failed") {
        assert.ok(
          calls.indexOf("builder node --input-type=module") >
            calls.lastIndexOf("up -d --no-build"),
        )
        if (scenario === "mcp-smoke-failed") {
          assert.ok(
            result.stderr.includes(
              "Release is active, but the public MCP smoke failed",
            ),
          )
        }
        assert.ok(calls.indexOf("pg_dump") < calls.indexOf("builder migrate"))
        assert.ok(
          calls.indexOf("builder migrate") < calls.indexOf("up -d --no-build"),
        )
        assert.equal(
          execFileSync("readlink", [join(root, "current")], {
            encoding: "utf8",
          }).trim(),
          `releases/${sha}`,
        )
      }
      if (scenario === "activation-failed") {
        assert.ok(calls.includes(`${old} compose`))
        assert.equal(
          execFileSync("readlink", [join(root, "current")], {
            encoding: "utf8",
          }).trim(),
          `releases/${old}`,
        )
      }
      assert.ok(!UNSAFE_COMMAND.test(calls))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test("migration fingerprint is stable and covers checked-in SQL", () => {
  const first = execFileSync(
    "node",
    ["scripts/deployment/migration-digest.mjs"],
    { encoding: "utf8" },
  )
  assert.match(first, DIGEST)
  assert.equal(
    execFileSync("node", ["scripts/deployment/migration-digest.mjs"], {
      encoding: "utf8",
    }),
    first,
  )
})

test("production Compose preserves builder binding and executor tmpfs options", () => {
  const dir = mkdtempSync(join(tmpdir(), "chatwork-compose-"))
  try {
    const dotenv = join(dir, "fixture.env")
    writeFileSync(dotenv, "# Synthetic Compose validation only\n", {
      mode: 0o600,
    })
    const config = JSON.parse(
      execFileSync(
        "docker",
        [
          "compose",
          "--env-file",
          dotenv,
          "-f",
          resolve("docker-compose.production.yml"),
          "config",
          "--format",
          "json",
        ],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            CHATWORK_ENV_FILE: dotenv,
            CHATWORK_RELEASE_SHA: "a".repeat(40),
            CHATWORK_IMAGE_PREFIX: "ghcr.io/fixture/chatworkai",
            APP_URL: "https://app.example.test",
            DATABASE_URL: "postgresql://fixture:fixture@postgres:5432/fixture",
            NEXT_PUBLIC_STORAGE_URL: "https://media.example.test/",
            S3_ENDPOINT: `https://${"a".repeat(32)}.r2.cloudflarestorage.com`,
            S3_BUCKET: "fixture",
            S3_ACCESS_KEY_ID: "fixture",
            S3_SECRET_ACCESS_KEY: "fixture",
            REALTIME_BROADCAST_SECRET: "b".repeat(32),
            JAVASCRIPT_EXECUTOR_TOKEN: "c".repeat(32),
            POSTGRES_PASSWORD: "d".repeat(32),
          },
        },
      ),
    )
    assert.equal(config.services.builder.environment.HOSTNAME, "0.0.0.0")
    assert.deepEqual(config.services["javascript-executor"].tmpfs, [
      "/tmp:size=16m,noexec,nosuid,nodev",
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("rollback drain probes the SDK event stream", () => {
  const sdk = readFileSync("packages/sdk/src/lib/zalo-account.ts", "utf8")
  const stream = sdk.match(SDK_EVENT_STREAM)[1]
  assert.ok(
    readFileSync("scripts/deployment/production.sh", "utf8").includes(
      `redis-cli --raw XLEN ${stream}`,
    ),
  )
})
