const HOUR_MS = 3_600_000
const WINDOWS = [24, 168, 720] as const

export function summarizeZaloUptime(
  buckets: Record<string, string>,
  now = Date.now(),
) {
  const currentHour = Math.floor(now / HOUR_MS)
  const totals = WINDOWS.map((hours) => ({
    hours,
    openMs: 0,
    closedMs: 0,
    unknownMs: hours * HOUR_MS,
  }))
  for (const value of Object.values(buckets)) {
    const [hour, open, closed] = value.split(":").map(Number)
    const age = currentHour - hour
    if (
      !(
        Number.isInteger(age) &&
        age >= 1 &&
        age <= 720 &&
        Number.isInteger(open) &&
        Number.isInteger(closed)
      ) ||
      open < 0 ||
      closed < 0 ||
      open + closed > HOUR_MS
    ) {
      continue
    }
    for (const total of totals) {
      if (age <= total.hours) {
        total.openMs += open
        total.closedMs += closed
        total.unknownMs -= open + closed
      }
    }
  }
  return totals
}
