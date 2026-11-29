import { expect, test } from "vitest"
import { runtimeState } from "@/features/agentos/schema"

const runId = "8eb0f669-d463-40f3-b02d-d090328337c1"
test.each([
  "queued",
  "applied",
])("%s requires a run and nonblank channel evidence", (status) => {
  const state = { run_id: runId, status, text: "" }
  expect(runtimeState.safeParse(state).success).toBe(false)
  expect(runtimeState.safeParse({ ...state, receipt: "  " }).success).toBe(
    false,
  )
  expect(
    runtimeState.safeParse({ ...state, receipt: "evidence-1" }).success,
  ).toBe(true)
})
test.each([
  "pending",
  "dispatch",
])("%s requires the exact draft text", (status) => {
  const state = { run_id: runId, status, text: "" }
  expect(runtimeState.safeParse(state).success).toBe(false)
  expect(runtimeState.safeParse({ ...state, draft: "  " }).success).toBe(false)
  expect(
    runtimeState.safeParse({ ...state, draft: "Confirm 16:00" }).success,
  ).toBe(true)
})
test("only an empty history can omit the run identity", () => {
  expect(
    runtimeState.safeParse({ run_id: null, status: "empty", text: "" }).success,
  ).toBe(true)
  expect(
    runtimeState.safeParse({ run_id: runId, status: "empty", text: "" })
      .success,
  ).toBe(false)
  expect(
    runtimeState.safeParse({ run_id: null, status: "answered", text: "Answer" })
      .success,
  ).toBe(false)
})
