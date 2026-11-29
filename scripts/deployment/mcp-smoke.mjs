const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "deployment-smoke", version: "1" },
  },
}

async function fetchJson(origin, path, status, options) {
  const response = await fetch(new URL(path, origin), {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  }).catch(() => {
    throw new Error(`${path} request failed`)
  })
  if (
    response.status !== status ||
    !response.headers.get("content-type")?.startsWith("application/json")
  ) {
    await response.body?.cancel()
    throw new Error(
      `${path} expected JSON HTTP ${status}, got HTTP ${response.status}`,
    )
  }
  const body = await response.json().catch(() => {
    throw new Error(`${path} returned invalid JSON`)
  })
  return { headers: response.headers, body }
}

async function smokeMcp(origin) {
  for (const [method, endpoint] of [
    ["GET", "/mcp/sse"],
    ["POST", "/mcp/messages"],
  ]) {
    const { headers, body } = await fetchJson(origin, endpoint, 401, {
      method,
      headers: {
        Accept: "application/json, text/event-stream",
        ...(method === "POST" && { "Content-Type": "application/json" }),
      },
      body: method === "POST" ? JSON.stringify(initialize) : undefined,
    })
    const metadataPath = `/.well-known/oauth-protected-resource${endpoint}`
    const challenge = headers.get("www-authenticate")
    if (
      !(
        challenge?.startsWith("Bearer ") &&
        challenge.includes(`resource_metadata="${origin}${metadataPath}"`)
      ) ||
      body.jsonrpc !== "2.0" ||
      typeof body.error?.code !== "number"
    ) {
      throw new Error(
        `${endpoint} did not return the expected MCP OAuth challenge`,
      )
    }
    const { body: metadata } = await fetchJson(origin, metadataPath, 200)
    if (
      metadata.resource !== `${origin}${endpoint}` ||
      !metadata.authorization_servers?.includes(origin) ||
      !metadata.scopes_supported?.includes("offline_access")
    ) {
      throw new Error(
        `${metadataPath} advertises the wrong resource, issuer, or OAuth scopes`,
      )
    }
  }

  const issuerPath = "/.well-known/oauth-authorization-server"
  const { body: issuer } = await fetchJson(origin, issuerPath, 200)
  if (issuer.issuer !== origin) {
    throw new Error(`${issuerPath} advertises the wrong issuer`)
  }
}

try {
  const origin = new URL(process.argv[2] ?? process.env.NEXT_PUBLIC_BUILDER_URL)
    .origin
  await smokeMcp(origin)
  console.log("Public MCP transport and OAuth discovery passed")
} catch (error) {
  console.error(`Public MCP smoke failed: ${error.message}`)
  process.exitCode = 1
}
