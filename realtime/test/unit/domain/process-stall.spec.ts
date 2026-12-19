import {
  MAX_FORGIVEN_STALL_MS,
  isExchangeActive,
  onProcessStall,
  stalledMsSince,
  startProcessStallWatch,
  stopProcessStallWatch,
} from "@domain/exchanges"

const now = () => new Date().getTime()
const stamp = () => now() as Timestamp

// A frozen process: the clock moves but no timer fires in between.
const freeze = (ms: number) => jest.setSystemTime(now() + ms)
// A running process: timers (the heartbeat) fire as time passes.
const run = (ms: number) => jest.advanceTimersByTime(ms)

beforeEach(() => {
  jest.useFakeTimers()
  jest.setSystemTime(new Date("2026-12-19T19:00:00Z"))
})

afterEach(() => {
  stopProcessStallWatch()
  jest.useRealTimers()
})

describe("ticker freshness across a process freeze", () => {
  it("still drops a ticker after 30 seconds of normal running", () => {
    startProcessStallWatch()
    const fetchedAt = stamp()

    run(29_000)
    expect(isExchangeActive(fetchedAt)).toBe(true)
    run(2_000)
    expect(isExchangeActive(fetchedAt)).toBe(false)
  })

  it("keeps a ticker through a 36 second freeze, as seen on the test cluster", () => {
    startProcessStallWatch()
    run(3_000)
    const fetchedAt = stamp()
    run(10_000)

    freeze(36_000)

    // a price request queued during the freeze runs before the heartbeat timer
    expect(isExchangeActive(fetchedAt)).toBe(true)
    // and it stays usable until the next cron tick would have refreshed it
    run(15_000)
    expect(isExchangeActive(fetchedAt)).toBe(true)
  })

  it("only forgives the frozen time: the 30 second rule resumes afterwards", () => {
    startProcessStallWatch()
    const fetchedAt = stamp()
    run(10_000)
    freeze(36_000)
    expect(isExchangeActive(fetchedAt)).toBe(true)

    // 10s before + 21s after the freeze = 31s of running without a refresh
    run(21_000)
    expect(isExchangeActive(fetchedAt)).toBe(false)
  })

  it("gives no credit to a ticker fetched after the freeze", () => {
    startProcessStallWatch()
    run(5_000)
    freeze(36_000)
    run(1_000)
    const fetchedAt = stamp()

    run(29_000)
    expect(isExchangeActive(fetchedAt)).toBe(true)
    run(2_000)
    expect(isExchangeActive(fetchedAt)).toBe(false)
  })

  it("does not forgive a freeze longer than the limit", () => {
    startProcessStallWatch()
    const fetchedAt = stamp()
    run(5_000)

    freeze(MAX_FORGIVEN_STALL_MS + 10_000)

    expect(isExchangeActive(fetchedAt)).toBe(false)
  })

  it("adds up several short freezes but stops at the limit", () => {
    startProcessStallWatch()
    const fetchedAt = stamp()

    freeze(50_000)
    run(1_000)
    freeze(50_000)
    expect(isExchangeActive(fetchedAt)).toBe(true)

    run(1_000)
    freeze(50_000)
    expect(isExchangeActive(fetchedAt)).toBe(false)
  })

  it("ignores ordinary event-loop lag", () => {
    startProcessStallWatch()
    const fetchedAt = stamp()
    freeze(4_000)

    expect(stalledMsSince(fetchedAt, now())).toBe(0)
  })

  it("reports nothing when the watch was never started", () => {
    const fetchedAt = stamp()
    freeze(36_000)

    expect(stalledMsSince(fetchedAt, now())).toBe(0)
    expect(isExchangeActive(fetchedAt)).toBe(false)
  })

  it("tells listeners about a freeze once", () => {
    const seen: number[] = []
    startProcessStallWatch()
    onProcessStall((lostMs) => seen.push(lostMs))

    run(5_000)
    freeze(36_000)
    run(5_000)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeGreaterThanOrEqual(35_000)
    expect(seen[0]).toBeLessThanOrEqual(37_000)
  })
})
