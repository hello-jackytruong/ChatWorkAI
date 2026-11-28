import { beforeEach, describe, expect, it, vi } from "vitest"
import { zaloAccountProxyService } from "../src/zalo-account/proxy.service"

const mocks = vi.hoisted(() => ({
  findProxy: vi.fn(),
  setProxy: vi.fn(),
  findSession: vi.fn(),
  findConnection: vi.fn(),
  findAccount: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
}))

vi.mock("@chatbotx.io/database/repositories", () => ({
  connectionRepository: { findById: mocks.findConnection },
  connectSessionRepository: { findByIdForWorkspace: mocks.findSession },
  integrationZaloAccountRepository: {
    findProxyConfiguration: mocks.findProxy,
    setProxyConfiguration: mocks.setProxy,
    findByInboxIdForWorkspace: mocks.findAccount,
  },
}))
vi.mock("@chatbotx.io/encryption", () => ({
  encryptedDataSchema: { parse: (value: unknown) => value },
  encryptUtils: { encryptObject: mocks.encrypt, decryptObject: mocks.decrypt },
}))

const BLOCKED_DESTINATION = /^Zalo proxy destination is not allowed$/
const INVALID_PROXY_URL = /^Invalid Zalo proxy URL$/
const scope = { workspaceId: "1", accountId: "5" }
const origin = "https://8.8.8.8"
const proxyUrl = "https://proxy-user:proxy-pass@8.8.8.8/"
const config = { encryptedUrl: { text: "ciphertext" }, origin }

describe("Zalo account proxy settings", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.findProxy.mockResolvedValue({ proxy: config })
    mocks.setProxy.mockResolvedValue(true)
    mocks.encrypt.mockResolvedValue(config.encryptedUrl)
    mocks.decrypt.mockResolvedValue({ url: proxyUrl })
  })

  it("encrypts authorization in account scope and returns only the origin", async () => {
    const result = await zaloAccountProxyService.update({ ...scope, proxyUrl })

    expect(mocks.encrypt).toHaveBeenCalledWith(
      { url: proxyUrl },
      "zalo-account:1:5:proxy",
    )
    expect(mocks.setProxy).toHaveBeenCalledWith({
      workspaceId: "1",
      id: "5",
      proxy: config,
    })
    expect(result).toEqual({ configured: true, origin })
    expect(await zaloAccountProxyService.get(scope)).toEqual(result)
  })

  it("rejects private or malformed destinations without logging the supplied secret", async () => {
    await expect(
      zaloAccountProxyService.update({
        ...scope,
        proxyUrl: "http://user:hidden@127.0.0.1:9999/",
      }),
    ).rejects.toThrow(BLOCKED_DESTINATION)
    await expect(
      zaloAccountProxyService.update({
        ...scope,
        proxyUrl: "http://user:hidden@8.8.8.8/wrong",
      }),
    ).rejects.toThrow(INVALID_PROXY_URL)
    expect(mocks.encrypt).not.toHaveBeenCalled()
    expect(mocks.setProxy).not.toHaveBeenCalled()
  })

  it("has no credentials to decrypt for direct routes and refuses unknown accounts", async () => {
    mocks.findProxy
      .mockResolvedValueOnce({ proxy: null })
      .mockResolvedValueOnce(undefined)
    expect(await zaloAccountProxyService.loadForAccount(scope)).toBeUndefined()
    await expect(
      zaloAccountProxyService.update({ ...scope, proxyUrl }),
    ).rejects.toThrow("Zalo Account not found")
    expect(mocks.decrypt).not.toHaveBeenCalled()
  })

  it("reads the target account only after checking the QR session workspace and provider", async () => {
    mocks.findSession.mockResolvedValue({
      provider: "zaloAccount",
      status: "pending",
      purpose: "reconnect",
      expiresAt: new Date(Date.now() + 10_000),
      targetConnectionId: "9",
    })
    mocks.findConnection.mockResolvedValue({
      workspaceId: "1",
      provider: "zaloAccount",
      inboxId: "8",
    })
    mocks.findAccount.mockResolvedValue({ id: "5" })
    expect(
      await zaloAccountProxyService.loadForSession({
        workspaceId: "1",
        sessionId: "7",
      }),
    ).toBe(proxyUrl)

    expect(mocks.findAccount).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "1",
      inboxId: "8",
    })
    expect(mocks.decrypt).toHaveBeenCalledWith(
      config.encryptedUrl,
      expect.anything(),
      "zalo-account:1:5:proxy",
    )
    await expect(
      zaloAccountProxyService.loadForSession({
        workspaceId: "2",
        sessionId: "7",
      }),
    ).rejects.toThrow("Zalo Account QR target is unavailable")
    expect(mocks.decrypt).toHaveBeenCalledTimes(1)
  })
})
