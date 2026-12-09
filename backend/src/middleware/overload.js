// §34 load shedding, bounded heavy work and per-request deadlines (API only — static files are never shed).
//
// Signals (sampled every 250 ms): event-loop delay p90 and event-loop utilisation of the last window, API requests
// in flight, V8 heap use vs. its limit. Above a threshold, NEW non-critical API requests get a fast
//   503 { success:false, error:{ code:'OVERLOADED', message, request_id } } + Retry-After
// while critical ones (health/ready, logout, test-attempt start/answers/submit) are always admitted. Heavy requests
// (uploads, recording chunks, exports, AI) shed at a lower level, are capped in concurrency and are refused when the heap
// is nearly full. Admission is proportional (AIMD admit probability), so goodput stays near capacity under overload
// and returns to 100 % within ~2.5 s once the signals are calm.
//
// Env (all optional): SHED_LAG_MS=200  SHED_ELU=0.97  SHED_MAX_INFLIGHT=400  SHED_HEAP_RATIO=0.85  MAX_CONCURRENT_HEAVY=16
//                     SHED_MIN_ADMIT=0.05  REQUEST_DEADLINE_MS=30000  SHED_DISABLED=1 (benchmarks of raw capacity only; tests: off unless SHED_ENABLED=1)
import v8 from 'node:v8';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== undefined ? Number(v) : d);
export const limits = {
  lagMs: num(process.env.SHED_LAG_MS, 200),
  // Saturation: event-loop utilisation (busy share of the last 250 ms). Above this for ≥ 500 ms, requests start to
  // queue in socket buffers where the lag signal cannot see them.
  elu: num(process.env.SHED_ELU, 0.97),
  maxInflight: num(process.env.SHED_MAX_INFLIGHT, 400),
  heapRatio: num(process.env.SHED_HEAP_RATIO, 0.85),
  maxHeavy: num(process.env.MAX_CONCURRENT_HEAVY, 16),
  deadlineMs: num(process.env.REQUEST_DEADLINE_MS, 30_000),
  // Off by default under NODE_ENV=test (parallel suites + sync seeding/bcrypt would trip it); SHED_ENABLED=1 opts in.
  disabled: process.env.SHED_DISABLED === '1' || (process.env.NODE_ENV === 'test' && process.env.SHED_ENABLED !== '1'),
  minAdmit: num(process.env.SHED_MIN_ADMIT, 0.05), // never shed 100 %: some traffic keeps flowing and measuring
};

// admit = probability that a new non-critical API request is admitted (AIMD: ×0.7 − 0.02 per overloaded 500 ms,
// +0.15 per calm 250 ms). Proportional shedding keeps goodput near capacity instead of rejecting everything.
// shedCount is per shedding episode (log line); shedTotal / shedByReason / deadlineTotal / abandoned are monotonic (metrics).
const state = { admit: 1, elu: 0, lagMs: 0, inflight: 0, heavy: 0, heapRatio: 0, shedding: false, shedCount: 0, since: 0, overPrev: false,
  shedTotal: 0, shedByReason: {}, deadlineTotal: 0, abandoned: 0 };
export const overloadState = () => ({ ...state, shedByReason: { ...state.shedByReason }, limits: { ...limits } });

let histogram = null;
let eluPrev = null;
let timer = null;
const heapLimit = v8.getHeapStatistics().heap_size_limit;

function sample() {
  state.lagMs = histogram ? Math.round(histogram.percentile(90) / 1e5) / 10 : 0;
  histogram?.reset();
  state.heapRatio = process.memoryUsage().heapUsed / heapLimit;
  const e = performance.eventLoopUtilization(eluPrev ?? undefined);
  eluPrev = performance.eventLoopUtilization();
  state.elu = Math.round(e.utilization * 1000) / 1000;
  // Two consecutive windows over a threshold (≥ 500 ms) — a single GC pause or OS hiccup does not shed.
  const overNow = state.lagMs > limits.lagMs || state.heapRatio > limits.heapRatio || state.elu > limits.elu;
  const over = overNow && state.overPrev;
  state.overPrev = overNow;
  // AIMD: multiplicative decrease while congested, additive increase in every uncongested window.
  if (over) state.admit = Math.max(limits.minAdmit, state.admit * 0.7 - 0.02);
  else if (!overNow) state.admit = Math.min(1, state.admit + 0.15);
  if (!state.shedding && state.admit < 1) {
    state.shedding = true;
    state.since = Date.now();
    state.shedCount = 0;
    logger.warn('load shedding on', { elu: state.elu, lag_ms: state.lagMs, inflight: state.inflight, heap_ratio: Math.round(state.heapRatio * 100) / 100 });
  } else if (state.shedding && state.admit >= 1) {
    state.shedding = false;
    logger.info('load shedding off', { shed: state.shedCount, duration_ms: Date.now() - state.since });
  }
}

/** Starts the sampler (idempotent; unref'd so it never keeps the process alive). */
export function startOverloadMonitor() {
  if (timer) return;
  histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  timer = setInterval(sample, 250);
  timer.unref();
}
export function stopOverloadMonitor() {
  if (timer) clearInterval(timer);
  histogram?.disable();
  timer = null;
}

/** Tests: force a state. */
export function _setOverloadForTest(patch) { Object.assign(state, patch); }

const CRITICAL = [
  /^\/api\/v1\/health(\/ready)?$/,
  /^\/api\/v1\/metrics$/, // monitoring must keep working exactly when the instance is overloaded (auth checked in the handler)
  /^\/api\/v1\/auth\/logout$/,
  /^\/api\/v1\/student\/tests\/\d+\/(start|answers|submit)$/, // never drop an exam answer
];
const HEAVY = [
  /^\/api\/v1\/recordings\/\d+\/chunks\/\d+$/,
  /^\/api\/v1\/exports\//,
  /^\/api\/v1\/auth\/me\/export$/,
  /^\/api\/v1\/ai\/conversations\/\d+\/(messages|escalate)$/,
];
// Long-running by design: streaming media, uploads and AI replies are not cut by the per-request deadline.
const NO_DEADLINE = [/\/stream$/, /\/chunks\/\d+$/, /\/upload$/, /^\/api\/v1\/ai\//, /^\/api\/v1\/exports\//, /\/download$/, /\.ics$/,
  /\/(file|attachment|answer-attachment)$/, /^\/api\/v1\/avatars\//, /^\/api\/v1\/auth\/me\/export$/]; // file downloads on slow links

const pathOf = (req) => String(req.originalUrl || req.url).split('?')[0];
export const isCritical = (req) => CRITICAL.some((r) => r.test(pathOf(req)));
export const isHeavy = (req) => req.method !== 'GET' && /^multipart\//i.test(req.get('content-type') || '')
  ? true : HEAVY.some((r) => r.test(pathOf(req)));

function reject(req, res, reason, retryAfter = 2) {
  state.shedCount += 1;
  state.shedTotal += 1;
  state.shedByReason[reason] = (state.shedByReason[reason] || 0) + 1;
  req.metricsRoute = '(shed)'; // metrics label: rejected before routing
  res.set('Retry-After', String(retryAfter));
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff'); // runs before the helmet headers (cheap rejection path)
  logger.debug('request shed', { request_id: req.id, path: pathOf(req), reason });
  return fail(res, 503, 'OVERLOADED', 'The server is very busy right now. Please retry in a few seconds.', [{ reason }]);
}

/** Mount on /api before body parsing (so shed requests cost almost nothing). */
export function loadShedder(req, res, next) {
  // The client already gave up (socket closed while the request waited in buffers): do no work for it at all.
  if (req.socket?.destroyed) { state.abandoned += 1; return undefined; }
  if (limits.disabled || isCritical(req)) return admit(req, res, next, false);
  const heavy = isHeavy(req);
  if (heavy) {
    if (state.heapRatio > limits.heapRatio * 0.9) return reject(req, res, 'memory', 5);
    if (state.heavy >= limits.maxHeavy) return reject(req, res, 'heavy_concurrency', 3);
    if (state.shedding || state.lagMs > limits.lagMs * 0.5) return reject(req, res, 'event_loop_lag', 3);
  } else {
    if (state.shedding && Math.random() >= state.admit) return reject(req, res, state.elu > limits.elu ? 'saturated' : 'event_loop_lag');
    if (state.inflight >= limits.maxInflight) return reject(req, res, 'inflight', 1);
  }
  return admit(req, res, next, heavy);
}

function admit(req, res, next, heavy) {
  state.inflight += 1;
  if (heavy) state.heavy += 1;
  let done = false;
  let deadline = null;
  const finish = () => {
    if (done) return;
    done = true;
    state.inflight -= 1;
    if (heavy) state.heavy -= 1;
    if (deadline) clearTimeout(deadline);
  };
  res.on('finish', finish);
  res.on('close', finish);
  const p = pathOf(req);
  if (limits.deadlineMs > 0 && !NO_DEADLINE.some((r) => r.test(p))) {
    deadline = setTimeout(() => {
      if (res.headersSent) return;
      req.timedOut = true;
      state.deadlineTotal += 1;
      logger.warn('request deadline exceeded', { request_id: req.id, method: req.method, path: p, deadline_ms: limits.deadlineMs });
      res.set('Retry-After', '5');
      fail(res, 503, 'SERVICE_UNAVAILABLE', 'The request took too long. Please try again.');
    }, limits.deadlineMs);
    deadline.unref();
  }
  return next();
}
