// The last value a provider actually fetched, and when — kept so one failed or
// slow refresh does not take a price away.
//
// The realtime store calls a ticker stale 30s after its timestamp, and the IBEX
// providers are the only USD source. Before this existed, the moment a rate
// cache expired the next tick had to get a fresh answer from IBEX inside that
// window or USD went unpriced, the health check went NOT_SERVING and kubernetes
// restarted the pod — for a condition a restart cannot fix.
//
// Age is counted from the *fetch*, never from the last time the value was
// served, so serving it cannot extend its own life. `maxAgeMs` is the hard
// bound on how old a rate this provider will ever hand out.

// How long past its normal cache lifetime a fetched rate may still be served
// while refreshes fail. Override per exchange entry with
// `config.staleIfErrorSeconds`; 0 turns the behaviour off.
export const DEFAULT_STALE_IF_ERROR_SECS = 300

// How long a failed request keeps the next one from being sent. This used to
// be the rate cache's own TTL, so raising `cacheSeconds` to ride out upstream
// gaps also stretched every backoff: with `cacheSeconds: 600`, one 5xx locked
// the pair out of IBEX for ten minutes. Override with
// `config.errorBackoffSeconds`.
//
// Deliberately shorter than the 15s polling tick. The store drops a ticker
// after 30s, so a backoff that swallows even one tick turns a single failed
// request on a cold start — when there is no last rate to serve — into 45s
// without a price. At 10s every tick still retries; the backoff only stops a
// burst inside one tick.
export const DEFAULT_ERROR_BACKOFF_SECS = 10

export const secondsFromConfig = ({
  value,
  fallback,
  allowZero = false,
}: {
  value: unknown
  fallback: number
  allowZero?: boolean
}): number => {
  if (value === undefined || value === null || value === "") return fallback
  const seconds = Number(value)
  if (!Number.isFinite(seconds)) return fallback
  if (seconds > 0 || (allowZero && seconds === 0)) return seconds
  return fallback
}

export type LastKnownGood<T> = {
  set: (value: T) => void
  get: () => T | undefined
  clear: () => void
  ageMs: () => number | undefined
}

export const LastKnownGood = <T>({
  maxAgeMs,
}: {
  maxAgeMs: number
}): LastKnownGood<T> => {
  let entry: { value: T; fetchedAt: number } | undefined

  const ageMs = () => (entry ? Date.now() - entry.fetchedAt : undefined)

  return {
    set: (value: T) => {
      entry = { value, fetchedAt: Date.now() }
    },
    get: () => {
      const age = ageMs()
      if (entry === undefined || age === undefined) return undefined
      // A clock stepped backwards must not make an old rate look young.
      if (age < 0 || age > maxAgeMs) return undefined
      return entry.value
    },
    clear: () => {
      entry = undefined
    },
    ageMs,
  }
}
