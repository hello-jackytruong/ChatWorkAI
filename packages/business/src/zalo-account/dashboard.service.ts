import {
  connectionRepository,
  integrationZaloAccountRepository,
} from "@chatbotx.io/database/repositories"
import { cacheConnections } from "@chatbotx.io/redis"
import { zaloAccountTransportKeys } from "@chatbotx.io/sdk"
import { sha256Hex } from "@chatbotx.io/utils/crypto"
import { connectionStateService } from "../connection/state-service"
import { zaloAccountFriendSyncService } from "./friend-sync.service"
import { projectZaloAccountRuntime, zaloAccountService } from "./service"
import { zaloAccountCommandTransportService } from "./transport.service"
import { summarizeZaloUptime } from "./uptime"

const GATEWAY_LEASE_PATTERN = /:\d+$/
const PAGE_SIZE = 20
const MAX_BATCH_SIZE = 10
const BATCH_CONCURRENCY = 3
const BURST_LIMIT = 10
const DAY_LIMIT = 50
const BURST_MS = 60_000
const DAY_MS = 86_400_000

const RESERVE_CAPACITY = `
local seen = redis.call("GET", KEYS[3])
if seen then return 2 end
local burst = tonumber(redis.call("GET", KEYS[1])) or 0
local daily = tonumber(redis.call("GET", KEYS[2])) or 0
if burst >= tonumber(ARGV[1]) or daily >= tonumber(ARGV[2]) then return 0 end
if redis.call("INCR", KEYS[1]) == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[3]) end
if redis.call("INCR", KEYS[2]) == 1 then redis.call("PEXPIRE", KEYS[2], ARGV[4]) end
redis.call("SET", KEYS[3], "1", "PX", ARGV[4])
return 1
`

type Redis = Awaited<ReturnType<typeof cacheConnections.useExisting>>
type BulkOperation = "reconnect" | "syncFriends" | "disable"
type BulkState =
  | "notFound"
  | "rateLimited"
  | "alreadySubmitted"
  | "failed"
  | "queued"
  | "incomplete"
  | "synced"
  | "disabled"
  | "stopUnconfirmed"
  | "requiresReauthorization"

type BulkInput = {
  workspaceId: string
  ownerId: string
  accountIds: string[]
  operation: BulkOperation
  commandId: string
  friendCursors?: Record<string, number>
}

const rateKeys = (workspaceId: string) => {
  const prefix = `zalo-account:{operations:${encodeURIComponent(workspaceId)}}:`
  return [`${prefix}burst`, `${prefix}daily`, `${prefix}command:`] as const
}

function readCount(value: string | null | undefined) {
  const count = Number(value)
  return Number.isSafeInteger(count) && count >= 0 ? count : null
}

async function runOperation(
  input: BulkInput,
  accountId: string,
  redis: Redis,
): Promise<{ status: BulkState; nextCursor?: number }> {
  const account = await zaloAccountService.findById({
    workspaceId: input.workspaceId,
    id: accountId,
  })
  if (!account) {
    return { status: "notFound" }
  }
  const connection = await connectionRepository.findByInboxId({
    inboxId: account.inboxId,
  })
  if (
    connection?.workspaceId !== input.workspaceId ||
    connection.provider !== "zaloAccount"
  ) {
    return { status: "notFound" }
  }
  if (
    input.operation !== "disable" &&
    connection.status !== "connected" &&
    connection.status !== "degraded"
  ) {
    return { status: "requiresReauthorization" }
  }
  const commandId = `zalo-bulk-${await sha256Hex(
    JSON.stringify([
      input.workspaceId,
      accountId,
      input.operation,
      input.commandId,
    ]),
  )}`
  const [burst, daily, commandPrefix] = rateKeys(input.workspaceId)
  const admitted = Number(
    await redis.eval(
      RESERVE_CAPACITY,
      3,
      burst,
      daily,
      commandPrefix + commandId,
      BURST_LIMIT,
      DAY_LIMIT,
      BURST_MS,
      DAY_MS,
    ),
  )
  if (admitted === 2) {
    return { status: "alreadySubmitted" }
  }
  if (admitted !== 1) {
    return { status: "rateLimited" }
  }
  const route = {
    workspaceId: input.workspaceId,
    inboxId: account.inboxId,
    accountId,
    commandId,
  }
  if (input.operation === "syncFriends") {
    const result = await zaloAccountFriendSyncService.sync({
      ...route,
      cursor: input.friendCursors?.[accountId],
    })
    return result.complete
      ? { status: "synced" }
      : { status: "incomplete", nextCursor: result.nextCursor }
  }
  if (input.operation === "disable") {
    await connectionStateService.disconnectInbox({
      ...route,
      ownerId: input.ownerId,
    })
  }
  try {
    await zaloAccountCommandTransportService.stopAndWait({
      ...route,
      commandId: `${commandId}-stop`,
      ttlMs: 30_000,
      waitTimeoutMs: 10_000,
    })
  } catch {
    return { status: "stopUnconfirmed" }
  }
  if (input.operation === "disable") {
    return { status: "disabled" }
  }
  await zaloAccountCommandTransportService.reconnect({
    ...route,
    ttlMs: 30_000,
  })
  return { status: "queued" }
}

export const zaloAccountDashboardService = {
  async list(input: { workspaceId: string; afterId?: string }) {
    const rows = await integrationZaloAccountRepository.listDashboardAccounts({
      ...input,
      limit: PAGE_SIZE + 1,
    })
    const page = rows.slice(0, PAGE_SIZE)
    const now = Date.now()
    const data = page.map((row) => {
      const { diagnostics, ...resource } = row
      return {
        ...resource,
        gatewayAvailable: false,
        socketOpen: null as boolean | null,
        recentActivityAt: null as string | null,
        uptime: summarizeZaloUptime({}, now),
      }
    })
    const usage = {
      source: "chatbotx_bulk_admission" as const,
      burst: {
        limit: BURST_LIMIT,
        used: null as number | null,
        windowMs: BURST_MS,
      },
      daily: {
        limit: DAY_LIMIT,
        used: null as number | null,
        windowMs: DAY_MS,
      },
    }
    try {
      const redis = await cacheConnections.useExisting()
      const [burst, daily] = rateKeys(input.workspaceId)
      const pipeline = redis.pipeline().mget(burst, daily)
      for (const row of page) {
        const scope = {
          workspaceId: input.workspaceId,
          runtime: { kind: "account" as const, id: row.id },
        }
        pipeline
          .mget(
            zaloAccountTransportKeys.lease(scope),
            zaloAccountTransportKeys.snapshot(scope),
          )
          .hgetall(zaloAccountTransportKeys.uptime(scope))
      }
      const results = await pipeline.exec()
      const counts = results?.[0]?.[1]
      if (Array.isArray(counts)) {
        usage.burst.used = readCount(counts[0])
        usage.daily.used = readCount(counts[1])
      }
      page.forEach((row, index) => {
        const snapshot = results?.[1 + index * 2]?.[1]
        const buckets = results?.[2 + index * 2]?.[1]
        const [lease, serialized] = Array.isArray(snapshot) ? snapshot : []
        const runtime = projectZaloAccountRuntime(
          row.diagnostics ?? undefined,
          lease ?? null,
          serialized ?? null,
          Array.isArray(snapshot),
        )
        data[index].gatewayAvailable =
          typeof lease === "string" && GATEWAY_LEASE_PATTERN.test(lease)
        data[index].socketOpen = runtime?.socketOpen ?? null
        data[index].recentActivityAt =
          runtime?.lastEventAt ?? runtime?.lastLifecycleAt ?? null
        if (buckets && typeof buckets === "object") {
          data[index].uptime = summarizeZaloUptime(
            buckets as Record<string, string>,
            now,
          )
        }
      })
    } catch {
      // An unavailable telemetry source leaves the affected fields unknown.
    }
    return {
      data,
      usage,
      through: new Date(Math.floor(now / 3_600_000) * 3_600_000).toISOString(),
      nextCursor: rows.length > PAGE_SIZE ? page.at(-1)?.id : undefined,
    }
  },

  async bulk(input: BulkInput) {
    const ids = [...new Set(input.accountIds)]
    if (ids.length > MAX_BATCH_SIZE) {
      throw new Error("Zalo bulk operation exceeds 10 accounts")
    }
    const redis = await cacheConnections.useExisting()
    const data: Array<{
      accountId: string
      status: BulkState
      nextCursor?: number
    }> = []
    for (let index = 0; index < ids.length; index += BATCH_CONCURRENCY) {
      const results = await Promise.all(
        ids.slice(index, index + BATCH_CONCURRENCY).map(async (accountId) => {
          try {
            const result = await runOperation(input, accountId, redis)
            return { accountId, ...result }
          } catch {
            return { accountId, status: "failed" as const }
          }
        }),
      )
      data.push(...results)
    }
    return { data }
  },
}
