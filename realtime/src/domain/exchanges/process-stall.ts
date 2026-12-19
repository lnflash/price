// A ticker is dropped from the price when it is older than 30 seconds (see
// isExchangeActive). That rule is there to notice an exchange that stopped
// answering. It misfires when the process itself was frozen: after a node
// stall of more than 30 seconds every ticker looks expired the moment the
// process resumes, and there is no price at all until the next cron tick
// refetches it (up to 15 seconds later), although no exchange failed.
//
// This module notices such a freeze and reports how much of a ticker's age
// was time the process was not running, so that time is not counted against
// the ticker. The next cron tick then refreshes it as usual.
//
// A freeze is detected by a heartbeat: a timer that fires every second. When
// two beats are more than STALL_THRESHOLD_MS apart, the process was not
// running in between. Readers also check the heartbeat themselves, because
// after a freeze a queued price request can run before the timer does.

const HEARTBEAT_MS = 1_000
const STALL_THRESHOLD_MS = 5_000
// A longer freeze is not forgiven: prices that old must not be served as
// current, and the watchers have to fetch new ones first.
export const MAX_FORGIVEN_STALL_MS = 120_000
// How long a stall is remembered. Any ticker fetched before it has been
// refreshed or dropped long before this.
const REMEMBER_STALL_MS = 10 * 60 * 1_000

type Stall = { endedAt: number; lostMs: number }

let heartbeat: NodeJS.Timeout | undefined
let lastBeatAt = 0
let stalls: Stall[] = []
const listeners: ((lostMs: number) => void)[] = []

const observe = (now: number): void => {
  if (!heartbeat) return

  const gap = now - lastBeatAt
  lastBeatAt = now
  if (gap <= STALL_THRESHOLD_MS) return

  stalls = stalls.filter((s) => now - s.endedAt < REMEMBER_STALL_MS)
  stalls.push({ endedAt: now, lostMs: gap - HEARTBEAT_MS })
  for (const listener of listeners) listener(gap - HEARTBEAT_MS)
}

/** Calls back each time a freeze is noticed, with its length in ms. */
export const onProcessStall = (listener: (lostMs: number) => void): void => {
  listeners.push(listener)
}

/** Starts the heartbeat. Without it no stall is ever reported. */
export const startProcessStallWatch = (): void => {
  if (heartbeat) return
  lastBeatAt = new Date().getTime()
  heartbeat = setInterval(() => observe(new Date().getTime()), HEARTBEAT_MS)
  heartbeat.unref()
}

export const stopProcessStallWatch = (): void => {
  if (heartbeat) clearInterval(heartbeat)
  heartbeat = undefined
  stalls = []
  listeners.length = 0
}

/**
 * Milliseconds between `since` and `now` during which the process was frozen,
 * or 0 when that adds up to more than MAX_FORGIVEN_STALL_MS.
 */
export const stalledMsSince = (since: number, now: number): number => {
  observe(now)

  let lostMs = 0
  for (const stall of stalls) {
    // only a freeze that began after the ticker was fetched aged it unfairly
    if (stall.endedAt - stall.lostMs >= since) lostMs += stall.lostMs
  }
  return lostMs > MAX_FORGIVEN_STALL_MS ? 0 : lostMs
}
