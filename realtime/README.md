# Price

The price service exposes a GRPC endpoint providing a near real-time BTC/USD price index based on the recent median of mid-prices from these exchanges and currency pairs:

- Bitfinex BTC/USD
- Binance BTC/USDT
- FTX BTC/USD

A health check/watch is also available to guard against price staleness.

The price index is calculated by polling each pair bid-ask price, calculating the mid and taking the median of the collection.

The services are:

- Price.GetPrice()
- Health.Check()
- Health.Watch()

For usage, see the [sample client](./test/examples/client-test.ts)

## Health checks

`Health.Check()` answers for two service names, and they mean different things:

| `service` | Answers | Use it for |
| --- | --- | --- |
| `""` | `SERVING` only while a fresh USD price exists and at least 70% of the configured currencies are priced. Goes `NOT_SERVING` during an upstream feed gap. | Readiness probes |
| `"liveness"` | `SERVING` whenever the process is up and answering. | Liveness probes |

Do not point a liveness probe at `""`. A restart cannot bring an upstream price
back, and it discards the last known rate the service would otherwise keep
serving.

## IBEX rate lifetime

Both IBEX providers (`ibex`, `ibex-swap`) take these per exchange entry, under `config`:

| Key | Default | Meaning |
| --- | --- | --- |
| `cacheSeconds` | `180` | How long a fetched rate is reused before IBEX is asked again. |
| `staleIfErrorSeconds` | `300` | How much longer the last fetched rate is served when that refresh fails. `0` turns it off. |
| `errorBackoffSeconds` | `10` | How long a failed request holds the next one back. Keep it under the cron interval unless skipping ticks is the intent. |

The oldest rate either provider will ever return is `cacheSeconds +
staleIfErrorSeconds`, counted from the moment it was fetched. Once a rate is
held, refreshes run in the background: a slow or failing IBEX does not delay
the answer.
