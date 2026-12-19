import { stalledMsSince } from "./process-stall"

export * from "./errors"
export * from "./process-stall"

export const isExchangeActive = (timestamp: Timestamp): boolean => {
  const staleAfter = 30 * 1000 // value in ms
  const now = new Date().getTime()
  // time the process itself was frozen does not count against the ticker
  return now - timestamp - stalledMsSince(timestamp, now) < staleAfter
}
