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
const PRIVATE_CREDENTIAL = /^[0-9a-f]{64}$/
const DIGEST = /^[0-9a-f]{64}\n$/

// Exercise the Ubuntu script on both CI and macOS. Tiny command adapters
// provide the GNU command semantics missing on a developer Mac.
for (const scenario of [
  "success",
  "agentos-enable",
  "agentos-disable",
  "agentos-activation-failed",
  "agentos-callback-failed",
  "agentos-public-callback-exposed",
  "agentos-backup-failed",
  "rollback-agentos",
  "rollback-agentos-legacy",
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
        for (const script of [
          "compare-production.py",
          "mcp-smoke.mjs",
          ...(release === sha
            ? [
                "derive-agentos-env.py",
                "agentos-callback-smoke.py",
                "agentos-public-smoke.mjs",
              ]
            : []),
          ...(release === sha ||
          ["agentos-disable", "rollback-agentos-legacy"].includes(scenario)
            ? ["provision-agentos.sql"]
            : []),
        ]) {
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
      const config = (
        encryptionKey,
        enabled = false,
        password = "fixture-agentos-password",
      ) =>
        JSON.stringify({
          services: {
            ...(enabled
              ? {
                  agentos: {
                    environment: {
                      AGENTOS_DB_PASSWORD: password,
                    },
                  },
                }
              : {}),
            builder: {
              environment: {
                AGENTOS_WORKSPACE_IDS: enabled ? "fixture-workspace" : "",
                BETTER_AUTH_SECRET: "fixture-release-auth-key",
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
    if [[ "${scenario}" == rollback-agentos-legacy && "$CHATWORK_RELEASE_SHA" == "${old.slice(0, 40)}" ]]; then
      printf '%s' '${config("old-key", true, "legacy-private-fixture")}'
    elif [[ ("${scenario}" == rollback-agentos-legacy || "${scenario}" == agentos-enable || "${scenario}" == agentos-public-callback-exposed || "${scenario}" == agentos-callback-failed || "${scenario}" == agentos-activation-failed || "${scenario}" == rollback-agentos) && "$CHATWORK_RELEASE_SHA" == "${sha.slice(0, 40)}" ]] || [[ "${scenario}" == agentos-disable && "$CHATWORK_RELEASE_SHA" == "${old.slice(0, 40)}" ]]; then
      printf '%s' '${config("old-key", true)}'
    elif [[ "${scenario}" == credential-change && "$CHATWORK_ENV_FILE" == *"${sha}/.env" ]]; then
      printf '%s' '${config("new-key")}'
    else
      printf '%s' '${config("old-key")}'
    fi ;;
  *'image inspect'*) echo "${scenario === "revision-mismatch" ? "wrong-revision" : "$CHATWORK_RELEASE_SHA"}" ;;
  *'agentos-public-smoke'*) ${scenario === "agentos-public-callback-exposed" ? "exit 1" : ":"} ;;
  *'builder node --input-type=module'*) ${scenario === "mcp-smoke-failed" ? "exit 1" : ":"} ;;
  *'builder seed'*) ${scenario === "seed-failed" ? "exit 1" : ":"} ;;
  *'builder migrate'*) ${scenario === "migration-failed" ? "exit 1" : ":"} ;;
  *'agentos python -'*) cat >/dev/null; ${scenario === "agentos-callback-failed" ? "exit 1" : ":"} ;;
  *'pg_database'*) echo "${["agentos-disable", "agentos-backup-failed"].includes(scenario) ? "t" : "f"}" ;;
  *'pg_dump'*'chatwork_agentos'*) ${scenario === "agentos-backup-failed" ? "exit 1" : "echo archive"} ;;
  *'provision-agentos'*)
    IFS= read -r supplied
    if [[ "${scenario}" == rollback-agentos-legacy ]]; then
      [[ "$supplied" == legacy-private-fixture ]] || exit 1
      touch "$CHATWORK_DEPLOY_ROOT/legacy-role-restored"
    fi
    cat >/dev/null ;;
  *'up -d --no-build'*'300 agentos'*) ${scenario === "agentos-activation-failed" ? "exit 1" : ":"} ;;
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
          "agentos-enable",
          "agentos-disable",
          "rollback-agentos",
          "rollback-agentos-legacy",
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
      if (scenario === "rollback-agentos-legacy") {
        assert.ok(existsSync(join(root, "legacy-role-restored")))
        assert.ok(!calls.includes("agentos python -"))
        assert.ok(
          calls.indexOf("stop agentos") < calls.indexOf("provision-agentos"),
        )
        assert.ok(
          calls.indexOf("provision-agentos") < calls.indexOf("300 agentos "),
        )
        assert.ok(!calls.includes("legacy-private-fixture"))
      }
      if (scenario === "agentos-public-callback-exposed") {
        assert.equal(
          execFileSync("readlink", [join(root, "current")], {
            encoding: "utf8",
          }).trim(),
          `releases/${old}`,
        )
        assert.ok(
          calls.indexOf("agentos-public-smoke") >
            calls.indexOf("agentos python -"),
        )
        assert.ok(
          calls.lastIndexOf("stop agentos") >
            calls.indexOf("agentos-public-smoke"),
        )
      }
      if (scenario === "agentos-callback-failed") {
        assert.equal(
          execFileSync("readlink", [join(root, "current")], {
            encoding: "utf8",
          }).trim(),
          `releases/${old}`,
        )
        assert.ok(
          calls.indexOf("agentos python -") >
            calls.indexOf("300 zalo-account-gateway "),
        )
        assert.ok(
          calls.lastIndexOf("stop agentos") > calls.indexOf("agentos python -"),
        )
        assert.ok(!calls.includes("builder node --input-type=module"))
      }
      if (scenario === "agentos-enable") {
        assert.ok(
          calls.indexOf("agentos python -") >
            calls.indexOf("300 zalo-account-gateway "),
        )
        assert.ok(calls.includes("300 agentos "))
        assert.ok(calls.includes("chatworkai-agentos:sha-"))
        assert.ok(calls.indexOf("pg_dump") < calls.indexOf("provision-agentos"))
        assert.ok(
          calls.indexOf("provision-agentos") < calls.indexOf("300 agentos "),
        )
        assert.ok(!calls.includes("fixture-agentos-password"))
      }
      if (
        [
          "agentos-disable",
          "rollback-agentos",
          "agentos-activation-failed",
        ].includes(scenario)
      ) {
        assert.ok(calls.includes("stop agentos"))
      }
      if (scenario === "agentos-backup-failed") {
        assert.ok(!calls.includes("builder migrate"))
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
    const render = (profiles = []) =>
      JSON.parse(
        execFileSync(
          "docker",
          [
            "compose",
            "--env-file",
            dotenv,
            "-f",
            resolve("docker-compose.production.yml"),
            ...profiles,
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
              DATABASE_URL:
                "postgresql://fixture:fixture@postgres:5432/fixture",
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
    const config = render()
    assert.equal(config.services.agentos, undefined)
    writeFileSync(
      dotenv,
      [
        "AGENTOS_WORKSPACE_IDS=fixture-workspace",
        "BETTER_AUTH_SECRET=fixture-original-builder-signing-secret",
        "AGENTOS_INTERNAL_SECRET=fixture-internal",
        "AGENTOS_DB_PASSWORD=fixture-agentos-db",
        "AGENTOS_OPENAI_API_KEY=fixture-provider",
        "OPENAI_API_KEY=fixture-global",
        "AGENTOS_BUILDER_URL=https://fixture-external.invalid",
        "UNRELATED_SECRET=fixture-private",
      ].join("\n"),
    )
    const valuesFile = join(dir, "synthetic-values.txt")
    execFileSync(
      "python3",
      ["scripts/deployment/derive-agentos-env.py", valuesFile],
      {
        input: JSON.stringify(render()),
      },
    )
    const enabled = render(["--env-file", valuesFile, "--profile", "agentos"])
    const runtime = enabled.services.agentos.environment
    assert.match(runtime.AGENTOS_DB_PASSWORD, PRIVATE_CREDENTIAL)
    assert.match(runtime.AGENTOS_INTERNAL_SECRET, PRIVATE_CREDENTIAL)
    assert.notEqual(
      runtime.AGENTOS_INTERNAL_SECRET,
      runtime.AGENTOS_DB_PASSWORD,
    )
    assert.equal(
      runtime.AGENTOS_INTERNAL_SECRET,
      enabled.services.builder.environment.AGENTOS_INTERNAL_SECRET,
    )
    assert.equal(runtime.POSTGRES_PASSWORD, undefined)
    assert.equal(runtime.BETTER_AUTH_SECRET, undefined)
    for (const service of Object.values(enabled.services)) {
      assert.equal(
        service.environment?.CHATWORK_DERIVED_AGENTOS_DB_PASSWORD,
        undefined,
      )
    }
    assert.equal(enabled.services.agentos.ports, undefined)
    assert.equal(
      enabled.services.agentos.environment.AGENTOS_BUILDER_URL,
      "http://builder:3000",
    )
    assert.equal(enabled.services.agentos.environment.OPENAI_API_KEY, undefined)
    assert.equal(
      enabled.services.agentos.environment.AGENTOS_MODEL_ID,
      undefined,
    )
    assert.equal(
      enabled.services.agentos.environment.UNRELATED_SECRET,
      undefined,
    )
    assert.equal(enabled.services.agentos.environment.DATABASE_URL, undefined)
    for (const [name, service] of Object.entries(enabled.services)) {
      if (name !== "agentos") {
        assert.ok(!service.environment?.AGENTOS_DB_PASSWORD)
        assert.ok(!service.environment?.AGENTOS_OPENAI_API_KEY)
      }
      if (!["agentos", "builder"].includes(name)) {
        assert.ok(!service.environment?.AGENTOS_INTERNAL_SECRET)
      }
    }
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
