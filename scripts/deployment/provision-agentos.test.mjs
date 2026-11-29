import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "node:test"

test("provisioning isolates the runtime on an existing cluster and preserves data on retry", {
  timeout: 120_000,
}, () => {
  const sql = readFileSync("scripts/deployment/provision-agentos.sql", "utf8")
  const container = `agentos-provision-test-${randomUUID()}`
  const password = randomUUID()
  const docker = (...args) =>
    execFileSync("docker", args, { encoding: "utf8", timeout: 60_000 })
  const query = (db, statement) =>
    docker(
      "exec",
      container,
      "psql",
      "-XAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      db,
      "-c",
      statement,
    ).trim()
  const provision = (targetPassword = password) =>
    spawnSync(
      "docker",
      [
        "exec",
        "-i",
        "-e",
        "AGENTOS_DB_PASSWORD",
        container,
        "psql",
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
        "-d",
        "postgres",
      ],
      {
        encoding: "utf8",
        input: sql,
        env: { ...process.env, AGENTOS_DB_PASSWORD: targetPassword },
      },
    )
  try {
    docker(
      "run",
      "-d",
      "--tmpfs",
      "/var/lib/postgresql:size=384m",
      "--name",
      container,
      "-e",
      "POSTGRES_PASSWORD=synthetic-fixture-only",
      "-e",
      "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256",
      "postgres:18-alpine",
    )
    docker(
      "exec",
      container,
      "sh",
      "-ec",
      "for i in $(seq 1 60); do pg_isready -h 127.0.0.1 -U postgres && exit 0; sleep 1; done; exit 1",
    )
    query("postgres", "CREATE TABLE inbox (id integer)")
    query("postgres", "CREATE ROLE chatwork_agentos")
    assert.notEqual(provision().status, 0)
    assert.equal(
      query(
        "postgres",
        "SELECT rolcanlogin FROM pg_roles WHERE rolname='chatwork_agentos'",
      ),
      "f",
    )
    query("postgres", "DROP ROLE chatwork_agentos")
    query("postgres", "CREATE DATABASE chatwork_agentos")
    assert.notEqual(provision().status, 0)
    query("postgres", "DROP DATABASE chatwork_agentos")
    const first = provision()
    assert.equal(first.status, 0, first.stderr)
    const asRuntime = (db, statement, loginPassword = password) =>
      spawnSync(
        "docker",
        [
          "exec",
          "-e",
          "PGPASSWORD",
          container,
          "psql",
          "-XAt",
          "-v",
          "ON_ERROR_STOP=1",
          "-h",
          "127.0.0.1",
          "-U",
          "chatwork_agentos",
          "-d",
          db,
          "-c",
          statement,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, PGPASSWORD: loginPassword },
        },
      )
    assert.equal(
      asRuntime(
        "chatwork_agentos",
        "CREATE TABLE session (id int); INSERT INTO session VALUES (42)",
      ).status,
      0,
    )
    const retry = provision()
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(
      asRuntime("chatwork_agentos", "SELECT id FROM session").stdout.trim(),
      "42",
    )
    assert.notEqual(asRuntime("postgres", "SELECT * FROM inbox").status, 0)
    query("postgres", "CREATE DATABASE restored_pilot OWNER chatwork_agentos")
    docker(
      "exec",
      container,
      "sh",
      "-ec",
      [
        "pg_dump -U postgres -Fc -d chatwork_agentos -f /tmp/pilot.dump",
        "pg_restore --list /tmp/pilot.dump >/dev/null",
        "pg_restore --exit-on-error -U postgres -d restored_pilot /tmp/pilot.dump",
      ].join("\n"),
    )
    assert.equal(
      asRuntime("restored_pilot", "SELECT id FROM session").stdout.trim(),
      "42",
    )
    const rotatedPassword = randomUUID()
    assert.equal(provision(rotatedPassword).status, 0)
    assert.notEqual(asRuntime("chatwork_agentos", "SELECT 1").status, 0)
    assert.equal(
      asRuntime(
        "chatwork_agentos",
        "SELECT id FROM session",
        rotatedPassword,
      ).stdout.trim(),
      "42",
    )
    assert.equal(provision(password).status, 0)
    assert.equal(
      asRuntime("chatwork_agentos", "SELECT id FROM session").stdout.trim(),
      "42",
    )
    assert.notEqual(
      asRuntime("chatwork_agentos", "SELECT 1", rotatedPassword).status,
      0,
    )
    query("postgres", "ALTER ROLE chatwork_agentos CREATEDB")
    assert.notEqual(provision().status, 0)
  } finally {
    docker("rm", "-fv", container)
  }
})
