const endpoint = new URL(
  "/api/internal/agentos/model-credential",
  process.env.APP_URL,
)
const response = await fetch(endpoint, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: "{}",
  redirect: "manual",
  signal: AbortSignal.timeout(10_000),
}).catch(() => {
  throw new Error("AgentOS public ingress probe failed")
})
await response.body?.cancel()
if (response.status !== 404) {
  throw new Error(
    `AgentOS public callback must return HTTP 404, received ${response.status}`,
  )
}
process.stdout.write("AgentOS public callback denial verified: HTTP 404\n")
