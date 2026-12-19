import { Mutex } from "async-mutex"
import axios from "axios"
import { metrics, type Counter } from "@opentelemetry/api"

import {
  InvalidTickerError,
  ExchangeServiceError,
  InvalidExchangeResponseError,
  UnknownExchangeServiceError,
} from "@domain/exchanges"
import { toPrice, toSeconds, toTimestamp } from "@domain/primitives"
import { LocalCacheService } from "@services/cache"
import { CacheKeys } from "@domain/cache"
import { baseLogger } from "@services/logger"
import IbexClient, { IbexUrls } from "ibex-client"
import { AuthenticationError } from "ibex-client/dist/errors"
import { IBEX } from "@config"

import {
  DEFAULT_ERROR_BACKOFF_SECS,
  DEFAULT_STALE_IF_ERROR_SECS,
  LastKnownGood,
  secondsFromConfig,
} from "../last-known-good"
import { AuthCache } from "../ibex/cache"
import { getIbexId, IBEX_RATES_V2_DEFAULT_TIMEOUT_MS, IbexExchangeService } from "../ibex"

// Module-scoped: shared by every base/quote pair of this provider. Only the
// Swap Rates leg runs inside it — see `fetchTicker` at the bottom.
const mutex = new Mutex()

// Why a pair is being served off the legacy Rates v2 provider instead of
// executable Swap Rates. Both are degraded states for the home market, and a
// responder needs to tell them apart: "IBEX cannot price this pair" is a
// standing condition, "the re-probe failed" is an incident.
type LegacyFallbackReason = "pair-unsupported" | "probe-failed"

// `refreshRealtimeData` stores whatever this provider returns under
// `exchangeName: "IbexSwap"`, so nothing downstream distinguishes an
// executable swap rate from a legacy mid-market one. Count every legacy serve
// so the divergence is correlatable in Prometheus rather than only greppable.
// Created lazily and then memoised for the life of the process, so it binds to
// whichever provider is installed on the *first* call. run-monitoring therefore
// installs the global provider before it starts anything that could price a
// pair — see the comment on `setGlobalMeterProvider` there.
let legacyServeCounter: Counter | undefined
const countLegacyServe = (attributes: {
  base: string
  quote: string
  reason: LegacyFallbackReason
}) => {
  try {
    if (!legacyServeCounter) {
      legacyServeCounter = metrics
        .getMeter("ibex-swap")
        .createCounter("ibex_swap_legacy_fallback_total", {
          description:
            "Tickers served from the legacy Ibex Rates v2 provider because Swap Rates could not price the pair",
        })
    }
    legacyServeCounter.add(1, attributes)
  } catch (error) {
    // instrumentation must never take pricing down
    baseLogger.debug({ error }, "IbexSwap: could not record legacy fallback metric")
  }
}

type SwapRatesHttpResult = { status: number; body: unknown }

// Returned by the mutex-guarded Swap Rates leg so the caller can run the legacy
// leg *outside* the mutex.
const UNSUPPORTED_PAIR = Symbol("swap-rates-unsupported-pair")

// How long a pair stays pinned to the legacy provider before Swap Rates is
// probed again. IBEX adding a missing pair (JMD above all) is the expected
// outcome, not a hypothetical, so the decision has to expire on its own rather
// than wait for a pod restart. Override with `config.unsupportedTtlSeconds`.
const DEFAULT_UNSUPPORTED_TTL_SECS = 3600

// Cap for the Swap Rates probe when the exchange entry configures none, or
// configures one that cannot be used. `createIbexSwap` passes the same value.
// Unlike Rates v2 (see IBEX_RATES_V2_DEFAULT_TIMEOUT_MS) GET /rates gets the
// 5s every other provider defaults to: a probe that times out falls back to
// the legacy leg rather than dropping the pair onto a mid-market FX provider.
export const DEFAULT_SWAP_RATES_TIMEOUT_MS = 5000

// GET /rates covers fewer currencies than the legacy Rates v2 endpoint: JMD,
// HTG and CAD (among others) answer 400 {"error":"to currency is not
// supported"} (verified live against sandbox). Those are not transient, and JMD
// is the home market — failing them here would leave the app pricing Jamaica
// off a mid-market FX provider instead of IBEX's own rate. Detect that answer
// and serve the pair from the legacy provider instead.
//
// Matched on the full "currency is not supported" phrase rather than a bare
// "not supported": an unrelated 400 (an entitlement or account-scope error,
// say) must not divert a pair that Swap Rates can actually price.
const isUnsupportedCurrencyBody = (body: unknown): boolean => {
  if (!body || typeof body !== "object") return false
  const { error } = body as { error?: unknown }
  return typeof error === "string" && /currency is not supported/i.test(error)
}

// IBEX "Swap Rates" provider (docs.poweredbyibex.io/reference/swap-rates).
//
// Unlike the legacy `ibex` provider (Rates v2, mid-market-ish, display-only),
// GET /rates returns *fee/spread-inclusive* rates for both directions, i.e.
// the prices IBEX will actually execute swaps at. Keeping it as a separate
// provider lets ops A/B the two via config without touching `ibex`.
export const IbexSwapExchangeService = async ({
  base,
  quote,
  config,
}: IbexSwapExchangeServiceArgs): Promise<IExchangeService | ExchangeServiceError> => {
  const cacheSeconds = Number(config?.cacheSeconds || 180)
  // Same fail-*closed* guard as `../ibex` and the `legacyTimeout` leg below —
  // one idiom for all three. A helm values `timeout: 10s` parses to NaN, and
  // axios reads the value with a plain truthiness check
  // (`if (own('timeout'))`), so NaN installs no cap at all. That matters more
  // here than anywhere else in this file: this probe runs inside the
  // module-scoped `mutex`, so an uncapped hung request parks the ticker of
  // every pair this provider serves for undici's ~300s.
  const configuredTimeout = Number(config?.timeout)
  const timeoutIsUsable = Number.isFinite(configuredTimeout) && configuredTimeout > 0
  const timeout = timeoutIsUsable ? configuredTimeout : DEFAULT_SWAP_RATES_TIMEOUT_MS
  if (config?.timeout !== undefined && !timeoutIsUsable) {
    baseLogger.warn(
      { base, quote, configuredTimeout: config.timeout, timeout },
      "IbexSwap: unusable `timeout` in exchange config, using the default cap instead",
    )
  }
  const configuredUnsupportedTtl = Number(config?.unsupportedTtlSeconds)
  const unsupportedTtlSecs =
    configuredUnsupportedTtl > 0 ? configuredUnsupportedTtl : DEFAULT_UNSUPPORTED_TTL_SECS

  // Same credentials, environment resolution and (redis-backed) token cache as
  // the legacy `ibex` provider — ibex-client owns the oauth client-credentials
  // flow. The lib does not expose GET /rates, so we issue that call ourselves
  // against the same hub base URL, inside the lib's withAuth wrapper.
  const Ibex = new IbexClient(
    {
      clientId: IBEX.clientId,
      clientSecret: IBEX.clientSecret,
      environment: IBEX.environment,
    },
    AuthCache,
  )
  const baseUrl = IbexUrls[IBEX.environment].hubUrl

  const cacheKey = `${CacheKeys.CurrentTicker}:IbexSwap:${base}:${quote}`
  const cacheTtlSecs = cacheSeconds > 0 ? cacheSeconds : 300

  // See ../last-known-good. Swap Rates answers are reused for `cacheSeconds`;
  // if the refresh after that fails, the same rates keep being served for up
  // to `staleIfErrorSeconds` more. Only rates Swap Rates itself returned are
  // remembered here — the legacy leg keeps its own, so an executable rate and
  // a mid-market one are never substituted for each other.
  const staleIfErrorSecs = secondsFromConfig({
    value: config?.staleIfErrorSeconds,
    fallback: DEFAULT_STALE_IF_ERROR_SECS,
    allowZero: true,
  })
  const errorBackoffSecs = secondsFromConfig({
    value: config?.errorBackoffSeconds,
    fallback: DEFAULT_ERROR_BACKOFF_SECS,
  })
  const lastKnownGood = LastKnownGood<IbexSwapRates>({
    maxAgeMs: (cacheTtlSecs + staleIfErrorSecs) * 1000,
  })
  const getLastKnownGood = () => (staleIfErrorSecs > 0 ? lastKnownGood.get() : undefined)
  const cacheKeyStatus = `${cacheKey}:status`
  const cacheKeyUnsupported = `${cacheKey}:unsupported`

  // Memoises the legacy service *instance* only — building it is the expensive
  // part. Whether we use it is decided by the TTL'd `:unsupported` cache entry,
  // never by this variable, so a pair that gains Swap Rates support recovers
  // without a restart.
  let legacyService: IExchangeService | null = null

  // Set once Swap Rates has told us this pair is unsupported, and cleared as
  // soon as a probe succeeds. It never suppresses a probe — the TTL'd
  // `:unsupported` entry alone decides that — it only decides what we serve
  // when a probe *fails*. Without it, the hour the flag ages out is an hour in
  // which any non-400 answer (a transient 500, a timeout) returns an error and
  // poisons `:status`, taking the home market off IBEX rates for the whole
  // status TTL. Clearing it on success is what keeps it from outliving the
  // condition it names: a pair that genuinely gains Swap Rates support must
  // not be knocked back onto legacy mid-market rates by the next transient
  // 5xx, silently, for the rest of the process's life.
  let hasFallenBack = false

  // What this pair is currently being served from, so a fallback shows up in
  // the logs without printing a line on every 15s tick. `null` = Swap Rates.
  // Both directions are logged at `warn` and carry a `fallback` field: one
  // level, one field bounds the whole episode for whoever is asking why JMD
  // moved differently from USD.
  let servingLegacyBecause: LegacyFallbackReason | null = null

  const noteServingLegacy = (reason: LegacyFallbackReason) => {
    if (servingLegacyBecause === reason) return
    servingLegacyBecause = reason
    baseLogger.warn(
      { base, quote, exchangeName: "IbexSwap", fallback: true, reason },
      reason === "pair-unsupported"
        ? "IbexSwap: serving legacy Ibex Rates v2 (mid-market) — Swap Rates does not support this pair"
        : "IbexSwap: serving legacy Ibex Rates v2 (mid-market) — the Swap Rates re-probe failed",
    )
  }

  const noteServingSwapRates = () => {
    if (servingLegacyBecause === null) return
    servingLegacyBecause = null
    baseLogger.warn(
      { base, quote, exchangeName: "IbexSwap", fallback: false },
      "IbexSwap: back on executable Swap Rates for this pair",
    )
  }

  // The backoff has its own clock. It used to share the rate cache's TTL, so
  // with `cacheSeconds: 600` a single 5xx from IBEX kept this pair from asking
  // again for ten minutes — an outage the pod could only end by being killed.
  const cacheErrorStatus = async (status: number) => {
    await LocalCacheService().set<number>({
      key: cacheKeyStatus,
      value: status,
      ttlSecs: toSeconds(errorBackoffSecs),
    })
  }

  const markPairUnsupported = async () => {
    hasFallenBack = true
    // From here the pair is priced by the legacy leg. Whatever Swap Rates last
    // said about it must not keep being served in front of that.
    lastKnownGood.clear()
    await LocalCacheService().set<number>({
      key: cacheKeyUnsupported,
      value: 1,
      ttlSecs: toSeconds(unsupportedTtlSecs),
    })
    baseLogger.warn(
      {
        base,
        quote,
        exchangeName: "IbexSwap",
        fallback: true,
        reprobeInSecs: unsupportedTtlSecs,
      },
      "IbexSwap: pair unsupported by Swap Rates, using legacy Ibex rates",
    )
  }

  const isPairUnsupported = async (): Promise<boolean> => {
    const flag = await LocalCacheService().get<number>(cacheKeyUnsupported)
    if (flag instanceof Error) return false
    return !!flag
  }

  const legacyTicker = async (): Promise<Ticker | ServiceError> => {
    if (!legacyService) {
      // The legacy leg gets its own cap rather than inheriting this probe's.
      // `createIbexSwap` defaults `timeout` to 5s for GET /rates, but Rates v2
      // deliberately ships the looser IBEX_RATES_V2_DEFAULT_TIMEOUT_MS (its
      // latency is unmeasured, and cutting it drops the pair onto a mid-market
      // FX provider — the exact outcome this fallback exists to prevent).
      // Forwarding `config` verbatim would hand the JMD fallback the 5s cap.
      // The same constant is what `createIbex` uses, so tightening Rates v2
      // cannot leave this leg — the whole point of this provider — behind.
      const configuredLegacyTimeout = Number(config?.legacyTimeout)
      const legacyTimeout =
        Number.isFinite(configuredLegacyTimeout) && configuredLegacyTimeout > 0
          ? configuredLegacyTimeout
          : IBEX_RATES_V2_DEFAULT_TIMEOUT_MS
      const legacy = await IbexExchangeService({
        base,
        quote,
        config: { ...config, timeout: legacyTimeout },
      })
      if (legacy instanceof Error) return legacy
      legacyService = legacy
    }
    return legacyService.fetchTicker()
  }

  const fetchViaLegacyProvider = async (
    reason: LegacyFallbackReason,
  ): Promise<Ticker | ServiceError> => {
    noteServingLegacy(reason)
    const result = await legacyTicker()
    // Both legs are down: back the pair off like any other failure here, so the
    // Swap Rates probe is not retried on every 15s tick while the legacy
    // provider cannot even be constructed. 503 is a synthetic marker — no Swap
    // Rates request produced it — and it only gates the probe, never the legacy
    // leg above.
    if (result instanceof Error) {
      await cacheErrorStatus(503)
      return result
    }
    // Counted here rather than next to the log, and only once the legacy leg
    // has actually produced a ticker: the metric's own description promises
    // *tickers served*, so a both-legs-down episode — where nothing is priced
    // at all — must not climb it once per tick. This is the signal used to
    // correlate "the displayed price was mid-market" with a divergence; an
    // outage inflating it by exactly the outage would make it useless for that.
    countLegacyServe({ base, quote, reason })
    return result
  }

  const getCachedRates = async (): Promise<IbexSwapRates | undefined> => {
    const cachedRates = await LocalCacheService().get<IbexSwapRates>(cacheKey)
    if (cachedRates instanceof Error) return undefined
    return cachedRates
  }

  const getLastRequestStatus = async (): Promise<number> => {
    const status = await LocalCacheService().get<number>(cacheKeyStatus)
    if (status instanceof Error) return 0
    return status
  }

  const fetchViaSwapRates = async (): Promise<
    Ticker | ServiceError | typeof UNSUPPORTED_PAIR
  > => {
    // Swap Rates responses carry no timestamp — rates are quoted "now"
    const timestamp = new Date().getTime()

    try {
      const cachedRates = await getCachedRates()
      if (cachedRates) return tickerFromRaw({ ...cachedRates, timestamp })

      // back off until the status cache expires if the last request errored
      const lastCachedStatus = await getLastRequestStatus()
      if (lastCachedStatus >= 400)
        return new UnknownExchangeServiceError(
          `Previous request failed. Error ${lastCachedStatus}`,
        )

      const fromId = getIbexId(base)
      const toId = getIbexId(quote)
      if (fromId === undefined)
        return new ExchangeServiceError(`Ibex Id not found for currency ${base}`)
      if (toId === undefined)
        return new ExchangeServiceError(`Ibex Id not found for currency ${quote}`)

      const swapRatesRequest = async (): Promise<{ data: SwapRatesHttpResult }> => {
        const token = await Ibex.authentication.storage.getAccessToken()
        if (typeof token !== "string")
          throw unauthorizedError("No IBEX access token in cache")

        const response = await axios.get(`${baseUrl}/rates`, {
          // IBEX expects the raw JWT: its openapi security scheme is an apiKey
          // header named "Authorization", not http-bearer. A "Bearer " prefix
          // is rejected with 401 (verified live against sandbox).
          headers: { Authorization: token },
          params: { from: fromId, to: toId },
          timeout,
          validateStatus: () => true, // HTTP errors are handled below
        })

        // a thrown { status: 401 } makes withAuth refresh the token and retry once
        if (response.status === 401)
          throw unauthorizedError("IBEX swap rates request unauthorized")

        return { data: { status: response.status, body: response.data } }
      }

      // Reuse ibex-client's auth plumbing (cached token, refresh + single retry
      // on 401). withAuth only ever reads `.data` off the response, so passing
      // our plain { data } envelope through the cast is safe.
      const authResp = await Ibex.authentication.withAuth(
        swapRatesRequest as unknown as Parameters<typeof Ibex.authentication.withAuth>[0],
      )
      if (authResp instanceof AuthenticationError)
        return new ExchangeServiceError(authResp.message)

      const { status, body } = authResp as SwapRatesHttpResult
      if (status === 400 && isUnsupportedCurrencyBody(body)) {
        await markPairUnsupported()
        return UNSUPPORTED_PAIR
      }
      if (status >= 400) {
        await cacheErrorStatus(status)
        return new UnknownExchangeServiceError(`Invalid response. Status ${status}`)
      }

      if (!isSwapRatesBodyValid(body))
        return new InvalidExchangeResponseError(
          "Invalid response. Missing rate or inverseRate.",
        )

      const rates: IbexSwapRates = { rate: body.rate, inverseRate: body.inverseRate }
      await LocalCacheService().set<IbexSwapRates>({
        key: cacheKey,
        value: rates,
        ttlSecs: toSeconds(cacheTtlSecs),
      })
      lastKnownGood.set(rates)

      // stamped now: `timestamp` above predates the request
      return tickerFromRaw({ ...rates, timestamp: new Date().getTime() })
    } catch (error) {
      baseLogger.error({ error }, "IbexSwap unknown error")
      return new UnknownExchangeServiceError(error.message || error)
    }
  }

  // Bound the *mutex hold*, not just the axios call. `timeout` is handed to
  // axios, which bounds GET /rates — but `withAuth` runs an OAuth token request
  // first, and that is a bare global `fetch` with no signal
  // (ibex-client/dist/authentication/index.js:28). On a cold token cache or an
  // expiry refresh a stalled auth host would therefore hang on undici's ~300s
  // defaults *inside* `mutex`, which is module-scoped — one lock for every
  // base/quote pair this provider serves. Racing the whole probe releases the
  // lock on schedule even though there is nothing to abort a bare `fetch` with.
  //
  // The losing branch keeps running: it cannot reject (`fetchViaSwapRates`
  // catches everything and returns an error value) and it writes only this
  // pair's own cache keys. Nothing writes `:status` on this path, so a capped
  // probe does not gate the legacy leg.
  const probeWithinTimeout = async (): Promise<
    Ticker | ServiceError | typeof UNSUPPORTED_PAIR
  > => {
    let capTimer: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<ServiceError>((resolve) => {
      capTimer = setTimeout(() => {
        baseLogger.warn(
          { base, quote, timeout },
          "IbexSwap: probe exceeded the configured timeout, releasing the shared lock",
        )
        resolve(new UnknownExchangeServiceError(`Swap Rates probe exceeded ${timeout}ms`))
      }, timeout)
    })

    try {
      return await Promise.race([fetchViaSwapRates(), cap])
    } finally {
      if (capTimer !== undefined) clearTimeout(capTimer)
    }
  }

  const fetchFreshTicker = async (): Promise<Ticker | ServiceError> => {
    // A pair Swap Rates has told us it does not support goes straight to the
    // legacy provider, ahead of the cached-error backoff inside
    // `fetchViaSwapRates` — a transient 500 on BTC:JMD must not knock the home
    // market onto a mid-market FX provider for the length of the status TTL.
    //
    // Deliberately outside `mutex`: that mutex is module-scoped, i.e. one lock
    // for every base/quote pair of this provider. The legacy leg has its own
    // (`../ibex`) plus a retry inside withAuth, so holding this one across it
    // would let a slow Rates v2 call for one fallen-back pair queue up every
    // other pair Swap Rates does serve.
    if (await isPairUnsupported()) return fetchViaLegacyProvider("pair-unsupported")

    const result = await mutex.runExclusive(probeWithinTimeout)
    if (result === UNSUPPORTED_PAIR) return fetchViaLegacyProvider("pair-unsupported")
    // A probe that succeeds is the only evidence the pair is priceable off
    // executable rates again, so it is also the only thing that clears
    // `hasFallenBack`. Leaving the flag set past a recovery would route the
    // next transient 5xx back to legacy mid-market rates — under the IbexSwap
    // name, with no log — on a pair Swap Rates can price, for the rest of the
    // process's life.
    if (!(result instanceof Error)) {
      hasFallenBack = false
      noteServingSwapRates()
      return result
    }
    // The re-probe above runs every time the `:unsupported` flag ages out, and
    // a probe can fail for reasons that have nothing to do with the pair being
    // supported again (5xx, timeout, malformed body). For a pair we have
    // already fallen back once, that answer must not become the tick's result:
    // it would both serve an error for the home market and — via the `:status`
    // write inside `fetchViaSwapRates` — suppress the legacy leg for the whole
    // status TTL. Keep serving legacy until a probe actually succeeds.
    if (hasFallenBack) return fetchViaLegacyProvider("probe-failed")
    return result
  }

  // One refresh per pair at a time: the polling loop ticks every 15s, and a
  // slow IBEX must not stack a new wait behind the shared lock on every tick.
  let refreshInFlight: Promise<Ticker | ServiceError> | undefined
  const refresh = (): Promise<Ticker | ServiceError> => {
    if (!refreshInFlight) {
      refreshInFlight = fetchFreshTicker().finally(() => {
        refreshInFlight = undefined
      })
    }
    return refreshInFlight
  }

  // Logged once per episode, both ways.
  let servingLastKnownGood = false
  const noteRefreshOutcome = (result: Ticker | ServiceError) => {
    if (result instanceof Error) {
      if (servingLastKnownGood) return
      servingLastKnownGood = true
      const ageMs = lastKnownGood.ageMs() ?? 0
      baseLogger.warn(
        {
          base,
          quote,
          exchangeName: "IbexSwap",
          stale: true,
          error: result.message,
          ageSeconds: Math.round(ageMs / 1000),
          maxAgeSeconds: cacheTtlSecs + staleIfErrorSecs,
        },
        "IbexSwap: refresh failed, serving the last known rates until it recovers or ages out",
      )
      return
    }
    if (!servingLastKnownGood) return
    servingLastKnownGood = false
    baseLogger.warn(
      { base, quote, exchangeName: "IbexSwap", stale: false },
      "IbexSwap: refresh recovered, serving fresh rates again",
    )
  }

  const fetchTicker = async (): Promise<Ticker | ServiceError> => {
    const timestamp = new Date().getTime()

    // Nothing Swap Rates returned is held for this pair (cold start, the last
    // rates aged out, or a pair served by the legacy leg, which keeps its
    // own): the caller gets whatever the refresh says, errors included.
    const lastRates = getLastKnownGood()
    if (lastRates === undefined) {
      const result = await refresh()
      // Only a success is worth noting here (it closes an episode); a failure
      // with nothing held is not "serving the last known rate", and the
      // polling loop already logs it.
      if (!(result instanceof Error)) noteRefreshOutcome(result)
      return result
    }

    // Still inside the normal cache lifetime — no request to make, and no
    // reason to queue behind another pair's.
    const cachedRates = await getCachedRates()
    if (cachedRates) return tickerFromRaw({ ...cachedRates, timestamp })

    // Past it: answer now with the rates we hold and refresh behind them. The
    // next tick picks the new ones up from the cache; a failure costs nothing
    // until the last rates reach their age limit.
    refresh().then(noteRefreshOutcome)
    return tickerFromRaw({ ...lastRates, timestamp })
  }

  return { fetchTicker }
}

const unauthorizedError = (message: string): Error & { status: number } =>
  Object.assign(new Error(message), { status: 401 })

const isSwapRatesBodyValid = (body: unknown): body is IbexSwapRates => {
  if (!body || typeof body !== "object") return false
  const { rate, inverseRate } = body as { rate?: unknown; inverseRate?: unknown }
  return (
    typeof rate === "number" &&
    Number.isFinite(rate) &&
    rate > 0 &&
    typeof inverseRate === "number" &&
    Number.isFinite(inverseRate) &&
    inverseRate > 0
  )
}

const tickerFromRaw = ({
  rate,
  inverseRate,
  timestamp,
}: {
  rate: number
  inverseRate: number
  timestamp: number
}): Ticker | InvalidTickerError => {
  if (rate > 0 && inverseRate > 0 && timestamp > 0) {
    // For from=base&to=quote, BOTH fields are quoted in quote-per-base units
    // (verified live on sandbox: BTC→USD returned rate=63968.8481,
    // inverseRate=64870.7251, with the Rates v2 mid ~64,407 sitting between):
    //   rate        = executable base→quote side (selling base — the bid)
    //   inverseRate = the other side of the same market (buying base — the ask)
    // `inverseRate` is NOT a reciprocal — each side carries its own
    // fee/spread — so there is no 1/x here; min/max keeps bid <= ask
    // however fees land.
    return {
      bid: toPrice(Math.min(rate, inverseRate)),
      ask: toPrice(Math.max(rate, inverseRate)),
      timestamp: toTimestamp(timestamp),
    }
  }

  return new InvalidTickerError()
}
