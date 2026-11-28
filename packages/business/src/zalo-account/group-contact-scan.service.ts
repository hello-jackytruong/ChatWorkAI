import { zaloAccountGroupContactScanRepository } from "@chatbotx.io/database/repositories"
import type { ZaloAccountGroupContactScan } from "@chatbotx.io/database/schema"
import {
  enqueueZaloAccountGroupContactScan,
  type ZaloAccountGroupContactScanJob,
} from "@chatbotx.io/worker-config"
import { conflictException, notFoundException } from "../errors"
import { zaloAccountGroupService } from "./group.service"
import { zaloAccountGroupReadService } from "./group-read.service"

type Scope = { workspaceId: string; accountId: string }
type PageJob = ZaloAccountGroupContactScanJob["data"]

const PAGES_PER_JOB = 8
const MAX_SCAN_PAGES = 100
const MAX_CANDIDATES = 2000
const CANDIDATES_PER_PAGE = 50
const unavailable = () => notFoundException("Zalo group contact scan not found")

function progress(state: ZaloAccountGroupContactScan, offset = 0) {
  const nextOffset = offset + CANDIDATES_PER_PAGE
  return {
    runId: state.runId,
    groupId: state.groupId,
    status: state.status,
    pages: state.pages,
    count: state.candidates.length,
    updatedAt: state.updatedAt,
    candidates: state.candidates.slice(offset, nextOffset),
    ...(state.candidates.length > nextOffset && { nextOffset }),
  }
}

const now = () => new Date().toISOString()

async function enqueue(scope: Scope, state: ZaloAccountGroupContactScan) {
  if (state.status === "running") {
    await enqueueZaloAccountGroupContactScan({
      workspaceId: scope.workspaceId,
      accountId: scope.accountId,
      runId: state.runId,
      generation: state.generation,
      offset: state.pages,
    })
  }
}

function isActive(
  state: ZaloAccountGroupContactScan | undefined,
  job: PageJob,
) {
  return (
    state?.runId === job.runId &&
    state.generation === job.generation &&
    state.status === "running" &&
    state.pages >= job.offset
  )
}

function mergePage(
  state: ZaloAccountGroupContactScan,
  page: Awaited<ReturnType<typeof zaloAccountGroupReadService.members>>,
) {
  const candidates = new Map(
    state.candidates.map((candidate) => [candidate.uid, candidate]),
  )
  if (page.visibility === "visible") {
    for (const member of page.members) {
      if (!member.isSelf && member.uid !== "0") {
        const existing = candidates.get(member.uid)
        candidates.set(member.uid, {
          uid: member.uid,
          ...(member.name || existing?.name
            ? { name: member.name || existing?.name }
            : {}),
        })
      }
    }
  }
  const cursor = page.nextCursor
  const pages = state.pages + 1
  let status: ZaloAccountGroupContactScan["status"] = "partial"
  if (page.visibility === "visible") {
    if (page.complete && !cursor && candidates.size <= MAX_CANDIDATES) {
      status = "complete"
    } else if (
      cursor &&
      !state.seenCursors.includes(cursor) &&
      candidates.size < MAX_CANDIDATES &&
      pages < MAX_SCAN_PAGES
    ) {
      status = "running"
    }
  }
  return {
    ...state,
    status,
    cursor,
    seenCursors: cursor ? [...state.seenCursors, cursor] : state.seenCursors,
    pages,
    candidates: [...candidates.values()].slice(0, MAX_CANDIDATES),
    updatedAt: now(),
  }
}

export const zaloAccountGroupContactScanService = {
  async get(input: Scope & { offset?: number }) {
    const state = await zaloAccountGroupContactScanRepository.read(input)
    return state ? progress(state, input.offset) : null
  },

  async start(input: Scope & { groupId: string; runId: string }) {
    const group = await zaloAccountGroupService.get({
      ...input,
      id: input.groupId,
    })
    if (!group.accessible) {
      throw unavailable()
    }
    const state = await zaloAccountGroupContactScanRepository.update(
      input,
      (current) => {
        if (
          current?.runId === input.runId &&
          current.groupId === input.groupId
        ) {
          return current
        }
        if (current?.status === "running") {
          throw conflictException(
            "A Zalo group contact scan is already running",
            "idempotencyKeyConflict",
          )
        }
        return {
          runId: input.runId,
          groupId: input.groupId,
          generation: 1,
          status: "running",
          pages: 0,
          candidates: [],
          seenCursors: [],
          updatedAt: now(),
        }
      },
    )
    if (!state) {
      throw unavailable()
    }
    await enqueue(input, state)
    return progress(state)
  },

  async control(input: Scope & { runId: string; action: "cancel" | "resume" }) {
    const state = await zaloAccountGroupContactScanRepository.update(
      input,
      (current) => {
        if (current?.runId !== input.runId) {
          throw unavailable()
        }
        if (input.action === "cancel" && current.status === "running") {
          return { ...current, status: "cancelled", updatedAt: now() }
        }
        if (
          input.action === "resume" &&
          ["failed", "cancelled"].includes(current.status)
        ) {
          return {
            ...current,
            status: "running",
            generation: current.generation + 1,
            updatedAt: now(),
          }
        }
        return current
      },
    )
    if (!state) {
      throw unavailable()
    }
    if (input.action === "resume") {
      await enqueue(input, state)
    }
    return progress(state)
  },

  async process(job: PageJob) {
    let state = await zaloAccountGroupContactScanRepository.read(job)
    for (let batch = 0; batch < PAGES_PER_JOB; batch++) {
      if (!(state && isActive(state, job))) {
        return
      }
      const previous = state
      const page = await zaloAccountGroupReadService.members({
        workspaceId: job.workspaceId,
        accountId: job.accountId,
        groupId: state.groupId,
        cursor: state.cursor,
        limit: 50,
      })
      state = await zaloAccountGroupContactScanRepository.update(
        job,
        (current) =>
          current && isActive(current, job) && current.pages === previous.pages
            ? mergePage(current, page)
            : undefined,
      )
    }
    if (state) {
      await enqueue(job, state)
    }
  },

  async fail(job: PageJob) {
    await zaloAccountGroupContactScanRepository.update(job, (current) =>
      current && isActive(current, job)
        ? { ...current, status: "failed", updatedAt: now() }
        : undefined,
    )
  },
}
