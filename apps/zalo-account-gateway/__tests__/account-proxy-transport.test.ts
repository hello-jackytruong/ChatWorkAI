import { once } from "node:events"
import { createServer } from "node:http"
import { get } from "node:https"
import { expect, it, vi } from "vitest"

const { checkSsrfSafety } = vi.hoisted(() => ({ checkSsrfSafety: vi.fn() }))
vi.mock("@chatbotx.io/business/net/ssrf", () => ({
  checkSsrfSafety,
}))

import {
  createAccountProxyTransport,
  isGlobalIpv6,
} from "../src/runtime/account-proxy-transport"
import { ZcaClient } from "../src/runtime/zca-client"

it("sends HTTP and WebSocket handshakes only to the pinned proxy and destination addresses", async () => {
  const routes = new Map<string, string[]>()
  const proxies = ["first", "second"].map((account) => {
    const proxy = createServer().listen(0, "127.0.0.1")
    routes.set(account, [])
    proxy.on("connect", (request, socket) => {
      routes
        .get(account)
        ?.push(`${request.url} ${request.headers["proxy-authorization"]}`)
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
    })
    return proxy
  })
  await Promise.all(proxies.map((proxy) => once(proxy, "listening")))
  checkSsrfSafety.mockImplementation(async (url: string) => ({
    unsafe: false,
    resolvedIps: [url.includes(".proxy.example") ? "127.0.0.1" : "8.8.4.4"],
  }))
  const proxyUrls = ["first", "second"].map((account, index) => {
    const address = proxies[index]?.address()
    if (!address || typeof address === "string") {
      throw new Error("Proxy fixture unavailable")
    }
    return `http://${account}:fake@${account}.proxy.example:${address.port}`
  })
  const [firstUrl, secondUrl] = proxyUrls
  if (!(firstUrl && secondUrl)) {
    throw new Error("Proxy transport fixture unavailable")
  }
  const first = new ZcaClient(undefined, firstUrl)
  const second = createAccountProxyTransport(secondUrl)
  try {
    const socketHandshake = new Promise<unknown>((resolve) => {
      get("https://socket.provider.example", {
        agent: second.agent,
        headers: { connection: "upgrade", upgrade: "websocket" },
      }).on("error", resolve)
    })
    await expect(first.loginQr(vi.fn())).rejects.toThrow(
      "Zalo Account proxy request failed",
    )
    await expect(socketHandshake).resolves.toMatchObject({
      message: "Zalo Account proxy connection failed",
    })
    expect(routes.get("first")).toEqual(["8.8.4.4:443 Basic Zmlyc3Q6ZmFrZQ=="])
    expect(routes.get("second")).toEqual(["8.8.4.4:443 Basic c2Vjb25kOmZha2U="])
  } finally {
    await Promise.all([first.cancel(), second.close()])
    await Promise.all(
      proxies.map(
        (proxy) => new Promise<void>((resolve) => proxy.close(() => resolve())),
      ),
    )
  }
})

it("rejects an unsafe resolver verdict without opening a proxy connection", async () => {
  checkSsrfSafety.mockResolvedValue({ unsafe: true })
  const transport = createAccountProxyTransport("http://proxy.example:8080")
  try {
    await expect(transport.fetch("https://provider.example")).rejects.toThrow(
      "Zalo Account proxy request failed",
    )
  } finally {
    await transport.close()
  }
})

it.each([
  "2001::1234",
  "2001:0000:0000:0000:0000:0000:0000:1234",
])("rejects equivalent transition IPv6 addresses (%s)", (address) => {
  expect(isGlobalIpv6(address)).toBe(false)
  expect(isGlobalIpv6("2606:4700:4700::1111")).toBe(true)
})
