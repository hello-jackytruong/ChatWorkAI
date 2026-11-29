import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHmac } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

test("derives private values from raw parsed credentials and separates their purposes", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentos-derived-"))
  try {
    const path = join(dir, "synthetic-values.txt")
    const auth = "same:@ /%$ source password for fixture"
    const derive = (db) => {
      const result = spawnSync(
        "python3",
        ["scripts/deployment/derive-agentos-env.py", path],
        {
          input: JSON.stringify({
            services: {
              postgres: { environment: { POSTGRES_PASSWORD: db } },
              builder: {
                environment: {
                  BETTER_AUTH_SECRET: auth,
                  DATABASE_URL: `postgres://fixture:${encodeURIComponent(db)}@postgres/test`,
                },
              },
            },
          }),
          encoding: "utf8",
        },
      )
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout + result.stderr, "")
      assert.equal(statSync(path).mode % 0o1000, 0o600)
      return Object.fromEntries(
        readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      )
    }
    const original = derive(auth)
    assert.equal(
      original.CHATWORK_DERIVED_AGENTOS_DB_PASSWORD,
      createHmac("sha256", auth)
        .update("chatworkai/agentos/database-password/v1")
        .digest("hex"),
    )
    assert.equal(
      original.CHATWORK_DERIVED_AGENTOS_INTERNAL_SECRET,
      createHmac("sha256", auth)
        .update("chatworkai/agentos/internal-secret/v1")
        .digest("hex"),
    )
    assert.notEqual(
      original.CHATWORK_DERIVED_AGENTOS_DB_PASSWORD,
      original.CHATWORK_DERIVED_AGENTOS_INTERNAL_SECRET,
    )
    const rotated = derive(`${auth}2`)
    assert.notEqual(
      rotated.CHATWORK_DERIVED_AGENTOS_DB_PASSWORD,
      original.CHATWORK_DERIVED_AGENTOS_DB_PASSWORD,
    )
    assert.equal(
      rotated.CHATWORK_DERIVED_AGENTOS_INTERNAL_SECRET,
      original.CHATWORK_DERIVED_AGENTOS_INTERNAL_SECRET,
    )
    assert.deepEqual(derive(auth), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
