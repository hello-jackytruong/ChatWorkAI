import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"

const run = promisify(execFile)

test("the Nginx public vhost denies AgentOS callbacks and the deployment probe requires HTTP 404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentos-nginx-"))
  const name = `agentos-nginx-test-${randomUUID()}`
  const config = join(dir, "default.conf")
  writeFileSync(
    config,
    "server { listen 80; include /etc/nginx/agentos.conf; location / { return 200; } }",
  )
  const docker = (...args) =>
    execFileSync("docker", args, { encoding: "utf8", timeout: 60_000 })
  try {
    docker(
      "run",
      "-d",
      "--name",
      name,
      "-p",
      "127.0.0.1::80",
      "-v",
      `${config}:/etc/nginx/conf.d/default.conf:ro`,
      "-v",
      `${resolve("scripts/deployment/nginx-agentos-callback.conf")}:/etc/nginx/agentos.conf:ro`,
      "nginx:alpine",
    )
    docker(
      "exec",
      name,
      "sh",
      "-ec",
      "for i in 1 2 3 4 5; do wget -qO /dev/null http://127.0.0.1/ && exit 0; sleep 1; done; exit 1",
    )
    const origin = `http://${docker("port", name, "80/tcp").trim()}`
    const probe = () =>
      run(process.execPath, ["scripts/deployment/agentos-public-smoke.mjs"], {
        env: { ...process.env, APP_URL: origin },
      })
    const result = await probe()
    assert.ok(
      result.stdout.includes("model-credential denial verified: HTTP 404"),
    )
    assert.ok(
      result.stdout.includes("workspace-tools denial verified: HTTP 404"),
    )
    assert.ok(
      result.stdout.includes("mcp-credential denial verified: HTTP 404"),
    )
    writeFileSync(
      config,
      "server { listen 80; location = /api/internal/agentos/model-credential { return 404; } location / { return 200; } }",
    )
    docker("exec", name, "nginx", "-s", "reload")
    // The old worker may accept requests for a moment during graceful reload.
    for (let attempt = 0; attempt < 30; attempt++) {
      const response = await fetch(
        new URL("/api/internal/agentos/workspace-tools", origin),
      )
      if (response.status === 200) {
        break
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
    }
    await assert.rejects(
      probe(),
      (err) =>
        err.stderr.includes("workspace-tools") &&
        err.stderr.includes("received 200"),
    )
  } finally {
    try {
      docker("rm", "-fv", name)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
for (const secondStatus of [400, 401, 302, 200]) {
  test(`AgentOS credential smoke checks both authorization paths with HTTP ${secondStatus} on the second request`, async () => {
    const secret = "private-synthetic-service-credential"
    const requests = []
    const server = createServer(async (req, res) => {
      let body = ""
      for await (const chunk of req) {
        body += chunk
      }
      requests.push({
        method: req.method,
        path: req.url,
        body,
        bearer: req.headers.authorization,
      })
      res.writeHead(req.headers.authorization ? secondStatus : 401, {
        Location: "/should-not-follow",
      })
      res.end("fixture-sensitive-body")
    })
    try {
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const probe = run(
        "python3",
        ["scripts/deployment/agentos-callback-smoke.py"],
        {
          env: {
            ...process.env,
            AGENTOS_BUILDER_URL: `http://127.0.0.1:${server.address().port}`,
            AGENTOS_INTERNAL_SECRET: secret,
          },
          timeout: 5000,
        },
      )
      if (secondStatus === 400) {
        const result = await probe
        assert.ok(result.stdout.includes("HTTP 401"))
        assert.ok(!result.stdout.includes(secret))
      } else {
        await assert.rejects(probe, (err) => {
          assert.ok(!err.stderr.includes(secret))
          assert.ok(!err.stderr.includes("fixture-sensitive-body"))
          return err.code === 1
        })
      }
      assert.deepEqual(
        requests,
        (secondStatus === 400
          ? ["model-credential", "workspace-tools", "mcp-credential"]
          : ["model-credential"]
        ).flatMap((route) =>
          [undefined, `Bearer ${secret}`].map((bearer) => ({
            method: "POST",
            path: `/api/internal/agentos/${route}`,
            body: "{}",
            bearer,
          })),
        ),
      )
    } finally {
      server.close()
    }
  })
}
