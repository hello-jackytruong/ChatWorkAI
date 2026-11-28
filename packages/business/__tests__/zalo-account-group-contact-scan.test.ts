import type { ZaloAccountGroupContactScan } from "@chatbotx.io/database/schema"
import { beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  update: vi.fn(),
  enqueue: vi.fn(),
  group: vi.fn(),
  members: vi.fn(),
}))

vi.mock("@chatbotx.io/database/repositories", () => ({
  zaloAccountGroupContactScanRepository: {
    read: mocks.read,
    update: mocks.update,
  },
}))
vi.mock("@chatbotx.io/worker-config", () => ({
  enqueueZaloAccountGroupContactScan: mocks.enqueue,
}))
vi.mock("../src/zalo-account/group.service", () => ({
  zaloAccountGroupService: { get: mocks.group },
}))
vi.mock("../src/zalo-account/group-read.service", () => ({
  zaloAccountGroupReadService: { members: mocks.members },
}))

import { zaloAccountGroupContactScanService as scan } from "../src/zalo-account/group-contact-scan.service"

const scope = { workspaceId: "1", accountId: "2" }
const runId = "3830525f-b334-4028-bbc8-661991052a3d"
let state: ZaloAccountGroupContactScan | undefined
beforeEach(() => {
  vi.resetAllMocks()
  state = undefined
  mocks.group.mockResolvedValue({ accessible: true })
  mocks.read.mockImplementation((input) =>
    input.workspaceId === scope.workspaceId ? state : undefined,
  )
  mocks.update.mockImplementation((input, patch) => {
    if (input.workspaceId === scope.workspaceId) {
      const next = patch(state)
      state = next ?? state
      return next
    }
  })
})

it("persists progress, ignores repeated provider UIDs, and isolates the same UID across workspaces", async () => {
  mocks.members
    .mockResolvedValueOnce({
      visibility: "visible",
      complete: false,
      nextCursor: "2",
      members: [
        { uid: "40", name: "Linh" },
        { uid: "50", name: "Thu" },
      ],
    })
    .mockResolvedValueOnce({
      visibility: "visible",
      complete: true,
      members: [{ uid: "50", name: "Thu" }, { uid: "60" }],
    })
  await scan.start({ ...scope, groupId: "3", runId })
  await scan.start({ ...scope, groupId: "3", runId })
  await scan.process({ ...scope, runId, generation: 1, offset: 0 })
  expect(await scan.get(scope)).toMatchObject({
    runId,
    status: "complete",
    pages: 2,
    count: 3,
    candidates: [
      { uid: "40", name: "Linh" },
      { uid: "50", name: "Thu" },
      { uid: "60" },
    ],
  })
  await expect(scan.get({ ...scope, workspaceId: "9" })).resolves.toBeNull()
  expect(mocks.members).toHaveBeenCalledTimes(2)
})

it("discards a provider page returned after cancellation and resumes with a fresh generation", async () => {
  await scan.start({ ...scope, groupId: "3", runId })
  mocks.members.mockImplementationOnce(async () => {
    await scan.control({ ...scope, runId, action: "cancel" })
    return { visibility: "visible", complete: true, members: [{ uid: "40" }] }
  })
  await scan.process({ ...scope, runId, generation: 1, offset: 0 })
  expect(await scan.get(scope)).toMatchObject({
    status: "cancelled",
    pages: 0,
    count: 0,
  })
  await scan.control({ ...scope, runId, action: "resume" })
  expect(mocks.enqueue).toHaveBeenLastCalledWith({
    ...scope,
    runId,
    generation: 2,
    offset: 0,
  })
  expect(await scan.get(scope)).toMatchObject({ status: "running" })
})
