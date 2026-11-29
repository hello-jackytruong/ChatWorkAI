import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { test } from "node:test"
import { promisify } from "node:util"

const exec = promisify(execFile)

for (const failure of [
  null,
  "missing transport",
  "wrong challenge",
  "wrong issuer",
  "wrong resource",
]) {
  test(`MCP release smoke detects ${failure ?? "a working OAuth transport"}`, async () => {
    const requests = []
    const server = createServer(async (request, response) => {
      const { method, url } = request
      const origin = `http://127.0.0.1:${server.address().port}`
      requests.push([method, url])
      response.setHeader("Content-Type", "application/json")
      if (url === "/mcp/messages" || url === "/mcp/sse") {
        if (failure === "missing transport") {
          response
            .writeHead(404, { "Content-Type": "text/html" })
            .end("Not Found")
          return
        }
        if (method === "POST") {
          let raw = ""
          for await (const chunk of request) {
            raw += chunk
          }
          if (JSON.parse(raw).method !== "initialize") {
            response.writeHead(400).end()
            return
          }
        }
        const endpoint = failure === "wrong challenge" ? `/mcp${url}` : url
        response
          .writeHead(401, {
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${endpoint}"`,
          })
          .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32_000 } }))
        return
      }
      if (url.startsWith("/.well-known/oauth-protected-resource/mcp/")) {
        response.end(
          JSON.stringify({
            resource:
              failure === "wrong resource"
                ? `${origin}/mcp`
                : url.replace("/.well-known/oauth-protected-resource", origin),
            scopes_supported: ["openid", "offline_access"],
            authorization_servers: [origin],
          }),
        )
        return
      }
      response.end(
        JSON.stringify({
          issuer:
            failure === "wrong issuer" ? "https://issuer.example.com" : origin,
        }),
      )
    })
    await once(server.listen(0, "127.0.0.1"), "listening")
    const args = [
      "scripts/deployment/mcp-smoke.mjs",
      `http://127.0.0.1:${server.address().port}`,
    ]
    try {
      if (failure) {
        await assert.rejects(exec(process.execPath, args), { code: 1 })
      } else {
        await exec(process.execPath, args)
        assert.deepEqual(requests, [
          ["GET", "/mcp/sse"],
          ["GET", "/.well-known/oauth-protected-resource/mcp/sse"],
          ["POST", "/mcp/messages"],
          ["GET", "/.well-known/oauth-protected-resource/mcp/messages"],
          ["GET", "/.well-known/oauth-authorization-server"],
        ])
      }
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
}
