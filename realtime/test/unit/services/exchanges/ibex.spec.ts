import {
  InvalidExchangeConfigError,
  UnknownExchangeServiceError,
  isExchangeActive,
} from "@domain/exchanges"
import { CacheKeys } from "@domain/cache"
import { toPrice } from "@domain/primitives"
import * as CacheImpl from "@services/cache"
import { defaultConfig, IBEX } from "@config"
import { baseLogger } from "@services/logger"
import { ExchangeFactory } from "@services/exchanges"
import {
  IBEX_RATES_V2_DEFAULT_TIMEOUT_MS,
  IbexExchangeService,
} from "@services/exchanges/ibex"

const sdkConfig = jest.fn()
const sdkGetRate = jest.fn()

jest.mock("ibex-client", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    // the generated api-sdk instance; `.config({ timeout })` overrides its
    // 30s default fetch timeout — for the Rates v2 request only, never for
    // the OAuth token request withAuth runs first
    ibex: { config: sdkConfig },
    getRate: sdkGetRate,
    authentication: {
      withAuth: jest.fn(),
      storage: { getAccessToken: jest.fn(async () => "test-token") },
    },
  })),
  IbexUrls: {
    production: { hubUrl: "https://ibexhub-api.poweredbyibex.io" },
    sandbox: { hubUrl: "https://ibexhub-api.sandbox.poweredbyibex.io" },
  },
}))

jest.mock("@config", () => ({
  ...jest.requireActual("@config"),
  IBEX: {
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    environment: "sandbox",
  },
}))

describe("IbexExchangeService", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // `clearAllMocks` wipes call records but keeps implementations, and the sdk
    // stand-in is module-scoped — so an implementation set by one test would
    // otherwise leak into every test after it.
    sdkGetRate.mockReset()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // The exchange factory has always passed a `timeout`
  // (services/exchanges/index.ts). Dropping it on the floor left every Rates v2
  // call with no client-side abort at all — the sdk installs one only when a
  // timeout is configured, and nothing configured it — doubled by withAuth's
  // single retry. And `ibex-swap` routes the pairs Swap Rates cannot price
  // (JMD, HTG, CAD) through here, on a 15s polling tick.
  it("caps the sdk fetch timeout at the configured timeout", async () => {
    const service = await IbexExchangeService({
      base: "BTC",
      quote: "JMD",
      config: { timeout: 5000 },
    })
    if (service instanceof Error) throw service

    expect(sdkConfig).toHaveBeenCalledWith({ timeout: 5000 })
  })

  it("caps the sdk fetch timeout even when no timeout is configured", async () => {
    const service = await IbexExchangeService({ base: "BTC", quote: "USD", config: {} })
    if (service instanceof Error) throw service

    expect(sdkConfig).toHaveBeenCalledWith({ timeout: 5000 })
  })

  // A helm values file hands `timeout` through as whatever the operator typed.
  // `timeout: 10s` parses to NaN, and the previous `if (timeout > 0)` guard
  // turned that into "never call .config()" — i.e. it failed *open*, silently
  // restoring the uncapped behaviour this change exists to remove.
  it.each([
    ["a non-numeric string", "10s"],
    ["an empty string", ""],
    ["zero", 0],
    ["a negative number", -1],
  ])(
    "still caps the sdk when the configured timeout is %s",
    async (_label: string, value: string | number) => {
      const warn = jest.spyOn(baseLogger, "warn").mockImplementation(() => undefined)

      const service = await IbexExchangeService({
        base: "BTC",
        quote: "JMD",
        config: { timeout: value },
      })
      if (service instanceof Error) throw service

      expect(sdkConfig).toHaveBeenCalledWith({ timeout: 5000 })
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ configuredTimeout: value, timeout: 5000 }),
        expect.stringContaining("unusable `timeout`"),
      )
    },
  )

  it("does not warn when the configured timeout is usable", async () => {
    const warn = jest.spyOn(baseLogger, "warn").mockImplementation(() => undefined)

    const service = await IbexExchangeService({
      base: "BTC",
      quote: "JMD",
      config: { timeout: 7000 },
    })
    if (service instanceof Error) throw service

    expect(sdkConfig).toHaveBeenCalledWith({ timeout: 7000 })
    expect(warn).not.toHaveBeenCalled()
  })

  // Rollout guard. Honouring `timeout` is a live behaviour change for a
  // provider prod still runs: it goes from *no* client-side cap (the sdk only
  // installs an abort controller when one is configured, and ibex-client never
  // configures one — the "30 seconds" is JSDoc the implementation does not
  // honour) to whatever the factory hands it. So the factory deliberately does
  // not hand it the 5000 every other provider defaults to: anything below the
  // documented 30s could start erroring calls that today wait and succeed,
  // dropping JMD onto a mid-market FX provider. Change this number with a
  // measured latency distribution in hand, not before.
  it("pins the Rates v2 default timeout so tightening it is deliberate", () => {
    expect(IBEX_RATES_V2_DEFAULT_TIMEOUT_MS).toBe(30000)
  })

  it("defaults the ibex provider to the shared Rates v2 timeout in the factory", async () => {
    const service = await ExchangeFactory().create({
      provider: "ibex",
      name: "ibex-factory-timeout-default",
      base: "BTC",
      quote: "JMD",
      quoteAlias: "",
      excludedQuotes: [],
      cron: "",
      config: {},
    })
    if (service instanceof Error) throw service

    expect(sdkConfig).toHaveBeenCalledWith({ timeout: IBEX_RATES_V2_DEFAULT_TIMEOUT_MS })
  })

  // Third copy of the same number: deployments that replace the `exchanges`
  // list wholesale take the shipped yaml's value, not `createIbex`'s. Without
  // this, tightening the constant would leave the yaml behind and no test
  // would notice.
  it("keeps the shipped default.yaml Ibex timeout in step with the constant", () => {
    const exchanges = (defaultConfig as { exchanges: ExchangeConfig[] }).exchanges
    const ibex = exchanges.find((exchange) => exchange.provider === "ibex")
    if (ibex === undefined) throw new Error("no ibex exchange in default.yaml")

    expect(ibex.config.timeout).toBe(IBEX_RATES_V2_DEFAULT_TIMEOUT_MS)
  })

  // `Ibex.ibex.config({ timeout })` bounds the Rates v2 *request* only. The
  // OAuth token request `withAuth` performs first is a bare global `fetch` with
  // no signal and no relation to the sdk core
  // (ibex-client/dist/authentication/index.js:28), so on a cold token cache or
  // an expiry refresh a stalled `auth.hub.poweredbyibex.io` hangs on undici's
  // ~300s defaults. This provider's mutex is module-scoped — one lock for every
  // base/quote pair — and `ibex-swap` routes its legacy leg through here, so an
  // unbounded hold stalls the ticker of every pair either provider serves.
  it("releases the shared mutex when a call outlives the configured timeout", async () => {
    const warn = jest.spyOn(baseLogger, "warn").mockImplementation(() => undefined)
    sdkGetRate.mockImplementation(
      async ({ secondary_currency_id }: { secondary_currency_id: number }) =>
        secondary_currency_id === 28 // JMD — stands in for a parked auth call
          ? new Promise(() => undefined)
          : { rate: 64000, updatedAtUnix: 1_700_000_000_000 },
    )

    const jmd = await IbexExchangeService({
      base: "BTC",
      quote: "JMD",
      config: { timeout: 50 },
    })
    const usd = await IbexExchangeService({
      base: "BTC",
      quote: "USD",
      config: { timeout: 50 },
    })
    if (jmd instanceof Error) throw jmd
    if (usd instanceof Error) throw usd

    const jmdInFlight = jmd.fetchTicker() // takes the lock and parks
    const usdInFlight = usd.fetchTicker() // queued behind it

    const blocked = Symbol("blocked")
    const usdResult = await Promise.race([
      usdInFlight,
      new Promise((resolve) => setTimeout(() => resolve(blocked), 2000)),
    ])
    expect(usdResult).not.toBe(blocked)
    expect(usdResult).toEqual({
      bid: toPrice(64000),
      ask: toPrice(64000),
      timestamp: expect.any(Number),
    })

    await expect(jmdInFlight).resolves.toBeInstanceOf(UnknownExchangeServiceError)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ base: "BTC", quote: "JMD", timeout: 50 }),
      expect.stringContaining("releasing the shared lock"),
    )
  })

  it("returns InvalidExchangeConfigError without credentials", async () => {
    const clientId = IBEX.clientId
    IBEX.clientId = ""

    try {
      const service = await IbexExchangeService({ base: "BTC", quote: "USD", config: {} })
      expect(service).toBeInstanceOf(InvalidExchangeConfigError)
      expect(sdkConfig).not.toHaveBeenCalled()
    } finally {
      IBEX.clientId = clientId
    }
  })

  // The outage this block exists for: IBEX is the only USD source, the store
  // drops a ticker 30s after its timestamp, and the health check follows the
  // store. Before, the first failed refresh after the rate cache expired left
  // USD unpriced and got the pod restarted.
  describe("when a refresh fails", () => {
    const { LocalCacheService } = jest.requireActual("@services/cache")
    const { ApiError } = jest.requireActual("ibex-client/dist/errors")
    const cacheKeyFor = (quote: string) => `${CacheKeys.CurrentTicker}:Ibex:BTC:${quote}`
    // stands in for the rate cache reaching its TTL
    const expireRateCache = (quote: string) =>
      LocalCacheService().clear(cacheKeyFor(quote))
    const clearPair = async (quote: string) => {
      await LocalCacheService().clear(cacheKeyFor(quote))
      await LocalCacheService().clear(`${cacheKeyFor(quote)}:status`)
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

    const quote = "EUR"
    let clock = 0

    beforeEach(async () => {
      await clearPair(quote)
      const realNow = Date.now
      clock = 0
      jest.spyOn(Date, "now").mockImplementation(() => realNow() + clock)
      jest.spyOn(baseLogger, "warn").mockImplementation(() => undefined)
      jest.spyOn(baseLogger, "error").mockImplementation(() => undefined)
    })

    const build = async (config: IbexConfig = {}) => {
      const service = await IbexExchangeService({
        base: "BTC",
        quote,
        config: { cacheSeconds: 600, ...config },
      })
      if (service instanceof Error) throw service
      return service
    }

    it("stamps a fresh rate with the fetch time, not IBEX's updatedAtUnix", async () => {
      // unix *seconds*, as in IBEX's own docs — read as ms it is January 1970
      sdkGetRate.mockResolvedValue({ rate: 64000, updatedAtUnix: 1_766_000_000 })
      const service = await build()

      const before = new Date().getTime()
      const ticker = await service.fetchTicker()
      if (ticker instanceof Error) throw ticker

      expect(ticker.timestamp).toBeGreaterThanOrEqual(before)
      expect(isExchangeActive(ticker.timestamp)).toBe(true)
    })

    it("keeps serving the last known rate", async () => {
      sdkGetRate.mockResolvedValueOnce({ rate: 64000 })
      const service = await build()
      await service.fetchTicker()

      await expireRateCache(quote)
      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))

      const ticker = await service.fetchTicker()
      expect(ticker).toEqual({
        bid: toPrice(64000),
        ask: toPrice(64000),
        timestamp: expect.any(Number),
      })
      if (ticker instanceof Error) throw ticker
      expect(isExchangeActive(ticker.timestamp)).toBe(true)
    })

    it("stops once the rate is older than cacheSeconds + staleIfErrorSeconds", async () => {
      sdkGetRate.mockResolvedValueOnce({ rate: 64000 })
      const service = await build({ staleIfErrorSeconds: 120 })
      await service.fetchTicker()

      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))

      clock = (600 + 119) * 1000
      expect(await service.fetchTicker()).not.toBeInstanceOf(Error)
      await settle()

      clock = (600 + 121) * 1000
      expect(await service.fetchTicker()).toBeInstanceOf(UnknownExchangeServiceError)
    })

    it("does not let serving the rate extend its life", async () => {
      sdkGetRate.mockResolvedValueOnce({ rate: 64000 })
      const service = await build({ staleIfErrorSeconds: 120 })
      await service.fetchTicker()
      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))

      for (clock = 601_000; clock < 720_000; clock += 15_000) {
        expect(await service.fetchTicker()).not.toBeInstanceOf(Error)
        await settle()
      }

      clock = 721_000
      expect(await service.fetchTicker()).toBeInstanceOf(UnknownExchangeServiceError)
    })

    it("serves nothing stale when staleIfErrorSeconds is 0", async () => {
      sdkGetRate.mockResolvedValueOnce({ rate: 64000 })
      const service = await build({ staleIfErrorSeconds: 0 })
      await service.fetchTicker()

      await expireRateCache(quote)
      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))

      expect(await service.fetchTicker()).toBeInstanceOf(UnknownExchangeServiceError)
    })

    it("has nothing to serve on a cold start, and says so", async () => {
      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))
      const service = await build()

      expect(await service.fetchTicker()).toBeInstanceOf(UnknownExchangeServiceError)
    })

    it("answers at once while IBEX hangs, and asks it only once", async () => {
      sdkGetRate.mockResolvedValueOnce({ rate: 64000 })
      const service = await build({ timeout: 60_000 })
      await service.fetchTicker()

      await expireRateCache(quote)
      let release: (value: unknown) => void = () => undefined
      sdkGetRate.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve
          }),
      )

      const blocked = Symbol("blocked")
      for (let tick = 0; tick < 3; tick++) {
        const result = await Promise.race([
          service.fetchTicker(),
          new Promise((resolve) => setTimeout(() => resolve(blocked), 500)),
        ])
        expect(result).not.toBe(blocked)
        expect(result).not.toBeInstanceOf(Error)
      }
      await settle()
      // one seeding call + one refresh, however many ticks arrived meanwhile
      expect(sdkGetRate).toHaveBeenCalledTimes(2)

      // the refresh lands: the next tick serves the new rate from the cache
      release({ rate: 65000 })
      await settle()
      expect(await service.fetchTicker()).toEqual({
        bid: toPrice(65000),
        ask: toPrice(65000),
        timestamp: expect.any(Number),
      })
    })

    it("backs off for errorBackoffSeconds, not for the rate cache's lifetime", async () => {
      const set = jest.fn()
      jest.spyOn(CacheImpl, "LocalCacheService").mockImplementation(() => ({
        get: (() => Promise.resolve(new Error())) as never,
        getOrSet: jest.fn(),
        set,
        clear: jest.fn(),
      }))
      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))
      const service = await build()

      await service.fetchTicker()

      expect(set).toHaveBeenCalledWith({
        key: `${cacheKeyFor(quote)}:status`,
        value: 503,
        ttlSecs: 10,
      })
    })

    it("does not ask IBEX again while the backoff holds", async () => {
      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))
      const service = await build()

      await service.fetchTicker()
      const second = await service.fetchTicker()

      expect(second).toBeInstanceOf(UnknownExchangeServiceError)
      expect((second as Error).message).toContain("Previous request failed")
      expect(sdkGetRate).toHaveBeenCalledTimes(1)

      // and it asks again as soon as the backoff is over
      clock = 11_000
      await service.fetchTicker()
      expect(sdkGetRate).toHaveBeenCalledTimes(2)
    })

    it("retries on the very next 15s tick when it holds nothing", async () => {
      // a cold start that meets one failed call must not sit out a tick: the
      // store drops USD 30s after its last good ticker
      sdkGetRate.mockResolvedValueOnce(new ApiError(new Error("502 from IBEX")))
      sdkGetRate.mockResolvedValue({ rate: 64000 })
      const service = await build()

      expect(await service.fetchTicker()).toBeInstanceOf(UnknownExchangeServiceError)
      clock = 15_000
      expect(await service.fetchTicker()).not.toBeInstanceOf(Error)
    })

    it("stamps a slow answer when it arrives, not when it was asked for", async () => {
      sdkGetRate.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ rate: 64000 }), 150)),
      )
      const service = await build()

      const asked = new Date().getTime()
      const ticker = await service.fetchTicker()
      if (ticker instanceof Error) throw ticker

      expect(ticker.timestamp - asked).toBeGreaterThanOrEqual(140)
    })

    it("logs the episode once each way", async () => {
      sdkGetRate.mockResolvedValueOnce({ rate: 64000 })
      const service = await build()
      await service.fetchTicker()

      sdkGetRate.mockResolvedValue(new ApiError(new Error("502 from IBEX")))
      for (clock = 601_000; clock < 700_000; clock += 31_000) {
        await service.fetchTicker()
        await settle()
      }
      const staleLogs = () =>
        (baseLogger.warn as jest.Mock).mock.calls.filter(
          ([fields]) => fields?.stale === true,
        )
      expect(staleLogs()).toHaveLength(1)
      expect(staleLogs()[0][0]).toEqual(
        expect.objectContaining({ base: "BTC", quote, maxAgeSeconds: 900 }),
      )

      sdkGetRate.mockResolvedValue({ rate: 65000 })
      clock += 31_000
      await service.fetchTicker()
      await settle()
      expect(baseLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ quote, stale: false }),
        expect.stringContaining("recovered"),
      )
    })
  })
})
