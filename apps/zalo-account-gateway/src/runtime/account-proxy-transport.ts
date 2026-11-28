import { request as httpRequest } from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { isIP } from "node:net"
import type { Duplex } from "node:stream"
import { type TLSSocket, connect as tlsConnect } from "node:tls"
import { checkSsrfSafety } from "@chatbotx.io/business/net/ssrf"
import { Dispatcher1Wrapper, Agent as FetchAgent } from "undici"

const connectTimeoutMs = 10_000
const proxyError = () => new Error("Zalo Account proxy connection failed")
const bareHost = (host: string) => host.replace(/^\[|\]$/g, "")
const urlHost = (host: string) => (host.includes(":") ? `[${host}]` : host)
const tlsServername = (host: string) => (isIP(host) ? undefined : host)
export function isGlobalIpv6(address: string) {
  const normalized = bareHost(new URL(`http://[${address}]`).hostname)
  const [first, second = ""] = normalized.split(":")
  const network = Number.parseInt(first ?? "", 16)
  // URL canonicalization compresses the leading zero word in 2001::/32.
  const subnet = second ? Number.parseInt(second, 16) : 0
  return (
    network >= 0x20_00 &&
    network < 0x40_00 &&
    network !== 0x20_02 &&
    network !== 0x3f_ff &&
    !(network === 0x20_01 && (subnet === 0 || subnet === 0xd_b8))
  )
}

const resolvePublicAddress = async (url: URL) => {
  const checked = await checkSsrfSafety(url.origin)
  const address = checked.unsafe ? undefined : checked.resolvedIps[0]
  if (
    !(address && isIP(address)) ||
    (isIP(address) === 6 && !isGlobalIpv6(address))
  ) {
    throw proxyError()
  }
  return address
}

const openTunnel = (
  proxy: URL,
  proxyAddress: string,
  destination: string,
  signal: AbortSignal,
): Promise<Duplex> =>
  new Promise((resolve, reject) => {
    const request = proxy.protocol === "https:" ? httpsRequest : httpRequest
    const auth =
      proxy.username || proxy.password
        ? Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
          ).toString("base64")
        : undefined
    const connect = request({
      hostname: proxyAddress,
      servername: tlsServername(bareHost(proxy.hostname)),
      rejectUnauthorized: true,
      port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: destination,
      headers: {
        host: destination,
        ...(auth ? { "proxy-authorization": `Basic ${auth}` } : {}),
      },
      agent: false,
      signal,
    })
    connect.on("error", reject)
    connect.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200 || head.length !== 0 || signal.aborted) {
        socket.destroy()
        reject(proxyError())
        return
      }
      resolve(socket)
    })
    connect.end()
  })

const secureTunnel = (
  socket: Duplex,
  hostname: string,
  signal: AbortSignal,
): Promise<TLSSocket> =>
  new Promise((resolve, reject) => {
    const connection = tlsConnect({
      socket,
      host: hostname,
      servername: tlsServername(hostname),
      rejectUnauthorized: true,
    })
    const onAbort = () => connection.destroy(proxyError())
    signal.addEventListener("abort", onAbort, { once: true })
    const onError = () => {
      signal.removeEventListener("abort", onAbort)
      reject(proxyError())
    }
    connection.once("error", onError)
    connection.once("secureConnect", () => {
      signal.removeEventListener("abort", onAbort)
      connection.removeListener("error", onError)
      resolve(connection)
    })
    if (signal.aborted) {
      onAbort()
    }
  })

export function createAccountProxyTransport(proxyUrl: string) {
  const proxy = URL.parse(proxyUrl)
  if (
    !(proxy && (proxy.protocol === "http:" || proxy.protocol === "https:")) ||
    proxy.pathname !== "/" ||
    proxy.search ||
    proxy.hash
  ) {
    throw proxyError()
  }

  const lifetime = new AbortController()
  const connect = async (hostname: string, port: string) => {
    const signal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(connectTimeoutMs),
    ])
    const host = bareHost(hostname)
    const target = new URL(`https://${urlHost(host)}:${port || 443}`)
    const [proxyAddress, targetAddress] = await Promise.all([
      resolvePublicAddress(proxy),
      resolvePublicAddress(target),
    ])
    signal.throwIfAborted()
    const socket = await openTunnel(
      proxy,
      proxyAddress,
      `${urlHost(targetAddress)}:${target.port || 443}`,
      signal,
    )
    return await secureTunnel(socket, host, signal)
  }

  const agent = new HttpsAgent()
  agent.createConnection = (options, callback) => {
    const hostname = options.host
    if (!(hostname && callback)) {
      throw proxyError()
    }
    // Node's HTTPS agent reads the socket only when the callback succeeds.
    const fail = callback as (error: Error) => void
    connect(hostname, String(options.port || 443)).then(
      (socket) => callback(null, socket),
      () => fail(proxyError()),
    )
    return null
  }

  const dispatcher = new FetchAgent({
    maxOrigins: 64,
    connect: (options, callback) => {
      if (options.protocol !== "https:") {
        callback(proxyError(), null)
        return
      }
      connect(options.hostname, options.port).then(
        (socket) => callback(null, socket),
        () => callback(proxyError(), null),
      )
    },
  })
  // Node 24's built-in fetch expects the previous dispatcher callbacks.
  const fetchDispatcher = new Dispatcher1Wrapper(dispatcher)

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const options = { ...init, dispatcher: fetchDispatcher }
    try {
      return await globalThis.fetch(input, options)
    } catch {
      throw new Error("Zalo Account proxy request failed")
    }
  }

  return {
    agent,
    fetch,
    close: async () => {
      lifetime.abort()
      agent.destroy()
      await dispatcher.destroy()
    },
  }
}
