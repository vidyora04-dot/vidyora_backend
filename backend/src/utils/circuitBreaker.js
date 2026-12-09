// §34 circuit breaker + timeout for outbound calls (SMTP, Anthropic, Google/YouTube). A slow or failing provider must not
// pile up requests: after `failureThreshold` consecutive failures the circuit OPENS and calls fail fast with 503
// SERVICE_UNAVAILABLE for `resetMs`; then one HALF-OPEN trial call decides whether it closes again.
//   const ai = breaker('anthropic', { timeoutMs: 60_000 });
//   await ai.call((signal) => client.messages.create({...}, { signal }));
import { ApiError } from './ApiError.js';
import { logger } from './logger.js';

const registry = new Map();

export class CircuitBreaker {
  constructor(name, { failureThreshold = 5, resetMs = 30_000, timeoutMs = 15_000 } = {}) {
    Object.assign(this, { name, failureThreshold, resetMs, timeoutMs });
    this.state = 'closed';
    this.failures = 0;
    this.openedAt = 0;
    this.trial = false;
    this.rejected = 0; // calls failed fast while open (metrics)
  }

  status() { return { name: this.name, state: this.currentState(), failures: this.failures, rejected: this.rejected }; }

  currentState() {
    if (this.state === 'open' && Date.now() - this.openedAt >= this.resetMs) return 'half_open';
    return this.state;
  }

  // Manual API for calls that are not a single promise (streams, fetch Responses with a 5xx status):
  //   const t = cb.allow(); if (!t) fail fast;  …then exactly one of cb.success(t) / cb.failure(err, t) / cb.release(t).
  // The ticket records whether this call holds the half-open trial slot; only that call frees it.
  allow() {
    const st = this.currentState();
    if (st === 'open' || (st === 'half_open' && this.trial)) { this.rejected += 1; return false; }
    if (st === 'half_open') this.trial = true;
    return { trial: st === 'half_open' };
  }
  #free(t) { if (!t || t.trial) this.trial = false; }
  success(t) { this.#free(t); this.onSuccess(); }
  failure(err, t) { this.onFailure(err); this.#free(t); }
  release(t) { this.#free(t); }

  /** fn(signal) → Promise. Rejects with ApiError SERVICE_UNAVAILABLE while open; aborts fn after timeoutMs. */
  async call(fn) {
    const st = this.currentState();
    if (st === 'open' || (st === 'half_open' && this.trial)) {
      this.rejected += 1;
      throw new ApiError('SERVICE_UNAVAILABLE', `${this.name} is temporarily unavailable. Please try again later.`);
    }
    // Only the call that took the half-open trial slot may release it: a slow call started while CLOSED that settles
    // during HALF_OPEN must not clear `trial` (that would let a second trial run concurrently).
    const ownsTrial = st === 'half_open';
    if (ownsTrial) this.trial = true;
    const ac = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        const e = new Error(`${this.name} timed out after ${this.timeoutMs} ms`);
        e.code = 'ETIMEDOUT';
        reject(e);
      }, this.timeoutMs);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([Promise.resolve().then(() => fn(ac.signal)), timeout]);
      this.onSuccess();
      return result;
    } catch (err) {
      if (!(err instanceof ApiError && err.status < 500)) this.onFailure(err);
      throw err;
    } finally {
      clearTimeout(timer);
      if (ownsTrial) this.trial = false;
    }
  }

  onSuccess() {
    if (this.state !== 'closed') logger.info('circuit closed', { circuit: this.name });
    this.state = 'closed';
    this.failures = 0;
  }

  onFailure(err) {
    this.failures += 1;
    if (this.currentState() === 'half_open' || this.failures >= this.failureThreshold) {
      if (this.state !== 'open' || this.currentState() === 'half_open') {
        logger.warn('circuit open', { circuit: this.name, failures: this.failures, error: { name: err?.name, message: err?.message, code: err?.code } });
      }
      this.state = 'open';
      this.openedAt = Date.now();
    }
  }
}

/** Shared named breaker (one per provider per process). */
export function breaker(name, opts) {
  if (!registry.has(name)) registry.set(name, new CircuitBreaker(name, opts));
  return registry.get(name);
}
export const breakerStatus = () => [...registry.values()].map((b) => b.status());
