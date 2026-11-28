import { beforeEach, describe, expect, it, vi } from "vitest"
import { zaloAccountDashboardService } from "../src/zalo-account/dashboard.service"
import { summarizeZaloUptime } from "../src/zalo-account/uptime"

const HOUR = 3_600_000
const END = 1000 * HOUR
const bucket = (hoursAgo: number, open: number, closed: number) =>
  `${1000 - hoursAgo}:${open}:${closed}`

describe("Zalo account uptime", () => {
  it("reports open and closed samples and leaves gaps and the unfinished hour unknown", () => {
    const result = summarizeZaloUptime(
      {
        a: bucket(1, 20_000, 10_000),
        b: bucket(25, 0, 30_000),
        c: bucket(170, 30_000, 0),
        d: bucket(721, 30_000, 0),
        e: bucket(0, 30_000, 0),
      },
      END + 5000,
    )

    expect(result).toEqual([
      {
        hours: 24,
        openMs: 20_000,
        closedMs: 10_000,
        unknownMs: 24 * HOUR - 30_000,
      },
      {
        hours: 168,
        openMs: 20_000,
        closedMs: 40_000,
        unknownMs: 168 * HOUR - 60_000,
      },
      {
        hours: 720,
        openMs: 50_000,
        closedMs: 40_000,
        unknownMs: 720 * HOUR - 90_000,
      },
    ])
  })

  it("does not infer an outage from absent or corrupt telemetry", () => {
    expect(
      summarizeZaloUptime({ a: bucket(1, 0, -20), b: "oops" }, END)[0],
    ).toEqual({
      hours: 24,
      openMs: 0,
      closedMs: 0,
      unknownMs: 24 * HOUR,
    })
  })
})

const mocks = vi.hoisted(() => ({
  findConnection: vi.fn(),
  findAccount: vi.fn(),
  capacity: vi.fn(),
  reconnect: vi.fn(),
  sync: vi.fn(),
  disconnect: vi.fn(),
  stop: vi.fn(),
}))

vi.mock("@chatbotx.io/database/repositories", () => ({
  connectionRepository: { findByInboxId: mocks.findConnection },
  integrationZaloAccountRepository: {},
}))
vi.mock("@chatbotx.io/redis", () => ({
  cacheConnections: {
    useExisting: () => Promise.resolve({ eval: mocks.capacity }),
  },
}))
vi.mock("../src/zalo-account/service", () => ({
  zaloAccountService: { findById: mocks.findAccount },
}))
vi.mock("../src/zalo-account/transport.service", () => ({
  zaloAccountCommandTransportService: {
    reconnect: mocks.reconnect,
    stopAndWait: mocks.stop,
  },
}))
vi.mock("../src/zalo-account/friend-sync.service", () => ({
  zaloAccountFriendSyncService: { sync: mocks.sync },
}))
vi.mock("../src/connection/state-service", () => ({
  connectionStateService: { disconnectInbox: mocks.disconnect },
}))

const scope = { workspaceId: "5", ownerId: "6", commandId: "batch" }

describe("Zalo account bulk operations", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.findAccount.mockImplementation(({ id }) =>
      Promise.resolve(id === "7" ? null : { inboxId: id }),
    )
    mocks.findConnection.mockResolvedValue({
      workspaceId: "5",
      provider: "zaloAccount",
      status: "connected",
    })
    mocks.capacity.mockResolvedValue(1)
  })

  it("returns ordered partial results and skips accounts out of scope", async () => {
    mocks.reconnect.mockImplementation(({ accountId }) =>
      accountId === "8"
        ? Promise.reject(new Error("provider failed"))
        : Promise.resolve(),
    )

    const result = await zaloAccountDashboardService.bulk({
      ...scope,
      operation: "reconnect",
      accountIds: ["1", "7", "8", "8", "2"],
    })

    expect(result.data).toEqual([
      { accountId: "1", status: "queued" },
      { accountId: "7", status: "notFound" },
      { accountId: "8", status: "failed" },
      { accountId: "2", status: "queued" },
    ])
    expect(mocks.findAccount).toHaveBeenCalledWith({
      workspaceId: "5",
      id: "7",
    })
    expect(mocks.capacity).toHaveBeenCalledTimes(3)
  })

  it("uses atomic workspace burst and daily admission and avoids duplicate dispatch", async () => {
    mocks.capacity.mockResolvedValueOnce(0).mockResolvedValueOnce(2)

    const result = await zaloAccountDashboardService.bulk({
      ...scope,
      operation: "syncFriends",
      accountIds: ["1", "2"],
    })

    expect(result.data.map(({ status }) => status).sort()).toEqual([
      "alreadySubmitted",
      "rateLimited",
    ])
    expect(mocks.capacity).toHaveBeenCalledWith(
      expect.stringContaining("daily >="),
      3,
      "zalo-account:{operations:5}:burst",
      "zalo-account:{operations:5}:daily",
      expect.stringContaining("zalo-account:{operations:5}:command:"),
      10,
      50,
      60_000,
      86_400_000,
    )
    expect(mocks.sync).not.toHaveBeenCalled()
  })

  it("reports a disabled account with an unconfirmed stop if the gateway is unavailable", async () => {
    mocks.stop.mockRejectedValue(new Error("gateway failed"))
    expect(
      await zaloAccountDashboardService.bulk({
        ...scope,
        operation: "disable",
        accountIds: ["1"],
      }),
    ).toEqual({ data: [{ accountId: "1", status: "stopUnconfirmed" }] })
    expect(mocks.disconnect).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "5",
        inboxId: "1",
        ownerId: "6",
      }),
    )
  })
})
