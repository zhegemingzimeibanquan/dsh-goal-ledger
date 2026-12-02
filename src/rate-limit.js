/**
 * A process-wide token bucket for embedding requests.
 *
 * The provider enforces an ACCOUNT-level rate limit, not a per-session one:
 * ten sessions scoring one turn each add up to ten requests in the same second,
 * and the analysis run adds its own batches on top. Before this existed every
 * caller fetched independently, so "more sessions" meant "more QPS" and the
 * account's `AccountRateLimitExceeded` (HTTP 429) was inevitable. All callers
 * now share one bucket, which makes the request rate a property of the plugin
 * instead of a property of how many sessions happen to be running.
 *
 * A 429 additionally calls `penalize(ms)`: the whole bucket pauses, so a burst
 * from one caller cannot keep hammering the endpoint while the others wait.
 *
 * The clock and sleep are injectable so the spacing logic can be tested without
 * spending seconds in a test run.
 */

export const DEFAULT_RPM = 30
export const MIN_RPM = 1
/** Far above any sane plan; the field is meant to be lowered, not raised. */
export const MAX_RPM = 600

function clampRpm(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_RPM
  return Math.min(MAX_RPM, Math.max(MIN_RPM, Math.floor(n)))
}

export class RateLimiter {
  /**
   * @param {object} options
   * @param {number} options.perMinute  sustained request rate (1..600)
   * @param {number} options.burst       max tokens; defaults to ~perMinute/10
   * @param {Function} options.now      clock in ms (tests inject a fake one)
   * @param {Function} options.sleep    async (ms) => void
   */
  constructor({
    perMinute = DEFAULT_RPM,
    burst,
    now = () => Date.now(),
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  } = {}) {
    this.now = now
    this.sleep = sleep
    this.pausedUntil = 0
    this.last = this.now()
    this.setRate(perMinute)
    this.burst = Math.max(1, Math.floor(burst ?? Math.min(10, Math.max(2, Math.round(this.perMinute / 10)))))
    this.tokens = this.burst
  }

  /** Change the sustained rate without losing the current token balance. */
  setRate(perMinute) {
    this.perMinute = clampRpm(perMinute)
    this.ratePerMs = this.perMinute / 60000
    if (this.burst) this.tokens = Math.min(this.tokens, this.burst)
  }

  /** Refill by elapsed time; continuous (not windowed on a minute boundary). */
  refill() {
    const t = this.now()
    const elapsed = t - this.last
    this.last = t
    if (elapsed > 0) {
      this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerMs)
    }
  }

  /** Resolve when this caller may spend one request token. */
  async acquire() {
    for (;;) {
      this.refill()
      const t = this.now()
      if (t >= this.pausedUntil && this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      const waitToken = this.tokens >= 1 ? 0 : (1 - this.tokens) / this.ratePerMs
      // One second is the longest useful single sleep here: the loop re-checks
      // after it, so a long penalty still releases waiters as soon as it ends.
      const wait = this.pausedUntil > t ? this.pausedUntil - t : waitToken
      await this.sleep(Math.max(1, Math.min(1000, wait)))
    }
  }

  /**
   * Hold every caller for `ms`. Used on HTTP 429 / Retry-After: one blocked
   * response means the account is over its limit, not just this request.
   */
  penalize(ms) {
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + n)
  }

  stats() {
    return {
      perMinute: this.perMinute,
      burst: this.burst,
      tokens: Math.round(this.tokens * 100) / 100,
      pausedMs: Math.max(0, this.pausedUntil - this.now())
    }
  }
}
