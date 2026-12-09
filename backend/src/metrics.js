// §34.6 GET /api/v1/metrics — Prometheus text exposition (format 0.0.4) for THIS instance.
//
// Access: (a) a direct loopback connection that was NOT proxied (no X-Forwarded-For / X-Real-IP / Forwarded header —
// nginx on the same host also connects from 127.0.0.1, so proxied requests never count as local), or (b)
// `Authorization: Bearer <METRICS_TOKEN>` (≥ 16 chars, compared in constant time). Anything else gets the same 404 as an
// unknown route. deploy/nginx.conf additionally denies /api/v1/metrics from outside.
//
// Privacy: labels are bounded and never carry PII — HTTP method (fixed set), Express route TEMPLATE
// (`/api/v1/batches/:id`, never the concrete URL, query or ids), status code, breaker/reason names. No user ids, emails,
// IPs, tokens, file names or class ids.
//
// Request metrics are recorded by metricsMiddleware (mounted first in src/app.js, so shed requests are counted too).
import fs from 'node:fs';
import crypto from 'node:crypto';
import v8 from 'node:v8';
import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { config } from './config/env.js';
import { fail } from './utils/response.js';
import { overloadState } from './middleware/overload.js';
import { breakerStatus } from './utils/circuitBreaker.js';
import { jobStats } from './utils/jobs.js';
import { passwordPoolStats } from './utils/passwordHasher.js';
import { publicCacheStats } from './middleware/publicCache.js';
import { liveStats } from './modules/live/live.ws.js';
import { isDraining } from './health.js';
import { isPrimary, instanceId } from './utils/instance.js';
import { rateLimitStoreKind } from './middleware/rateLimitStore.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// ---------- request metrics ----------
/** Seconds. 0.3 and 0.5 match the §34 read/write p95 targets so SLO burn can be read straight off the buckets. */
export const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2.5, 5, 10];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const MAX_ROUTES = 1000; // hard cap on distinct (method, route) pairs; overflow is folded into route="(other)"

const counts = new Map(); // `${method}\t${route}\t${status}` → n
const hists = new Map(); // `${method}\t${route}` → { b: number[], sum, n }

/** Route template label: Express route path for matched API routes, a fixed token otherwise (never the raw URL). */
export function routeLabel(req) {
  if (req.metricsRoute) return req.metricsRoute; // set by the load shedder ('(shed)')
  const url = String(req.originalUrl || req.url || '');
  if (!url.startsWith('/api/')) return '(static)';
  // Every module router is mounted on /api/v1 without a further prefix (src/routes.js), so the template is exact.
  if (req.route?.path !== undefined && url.startsWith('/api/v1/')) return `/api/v1${[].concat(req.route.path).join('|')}`;
  return '(unmatched)';
}

function observe(method, route, status, seconds) {
  const m = METHODS.has(method) ? method : 'OTHER';
  let hk = `${m}\t${route}`;
  if (!hists.has(hk) && hists.size >= MAX_ROUTES) { route = '(other)'; hk = `${m}\t${route}`; }
  const ck = `${hk}\t${status}`;
  counts.set(ck, (counts.get(ck) || 0) + 1);
  let h = hists.get(hk);
  if (!h) { h = { b: new Array(BUCKETS.length).fill(0), sum: 0, n: 0 }; hists.set(hk, h); }
  for (let i = 0; i < BUCKETS.length; i += 1) if (seconds <= BUCKETS[i]) { h.b[i] += 1; break; } // cumulated at render
  h.sum += seconds;
  h.n += 1;
}

/** First middleware of the app: one observation per finished (or aborted → status 499) request. */
export function metricsMiddleware(req, res, next) {
  const start = process.hrtime.bigint();
  const record = (status) => {
    observe(req.method, routeLabel(req), status, Number(process.hrtime.bigint() - start) / 1e9);
  };
  // 'close' fires once for every response, finished or not (one listener instead of finish + close).
  res.on('close', () => record(res.writableFinished ? res.statusCode : 499)); // 499 = client went away first
  next();
}

/** Tests only. */
export function _resetMetrics() { counts.clear(); hists.clear(); }

// ---------- event-loop lag since the previous scrape ----------
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

// ---------- access control ----------
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1)$/;
const isLoopback = (addr) => LOOPBACK.test(String(addr || '').replace(/^::ffff:/i, ''));

/** Direct, un-proxied loopback connection (curl on the host / inside the container, docker healthcheck). */
export function isLocalScrape(req) {
  if (!isLoopback(req.socket?.remoteAddress)) return false;
  const h = req.headers;
  return !h['x-forwarded-for'] && !h['x-real-ip'] && !h.forwarded;
}

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
function tokenOk(req) {
  const token = process.env.METRICS_TOKEN || '';
  if (token.length < 16) return false; // unset or too short to be a secret → token access disabled
  const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
  return !!m && crypto.timingSafeEqual(digest(m[1]), digest(token));
}

// ---------- exposition ----------
const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const labels = (o) => {
  const e = Object.entries(o);
  return e.length ? `{${e.map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}` : '';
};
const num = (v) => (Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e6) : '0');

function fileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

const BREAKER_STATE = { closed: 0, half_open: 1, open: 2 };

export function renderMetrics() {
  const out = [];
  const metric = (name, type, help, samples) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [l, v] of samples) out.push(`${name}${labels(l)} ${num(v)}`);
  };

  metric('vidyora_build_info', 'gauge', 'Build and instance information (value is always 1).',
    [[{ version, node: process.version, role: isPrimary() ? 'primary' : 'worker', instance: instanceId() || 'default' }, 1]]);
  metric('vidyora_draining', 'gauge', '1 while the instance is shutting down (readiness 503).', [[{}, isDraining() ? 1 : 0]]);

  // HTTP
  const reqSamples = [...counts].map(([k, n]) => { const [method, route, status] = k.split('\t'); return [{ method, route, status }, n]; });
  metric('vidyora_http_requests_total', 'counter', 'Finished HTTP requests by method, route template and status (499 = client aborted).', reqSamples);
  out.push('# HELP vidyora_http_request_duration_seconds HTTP request duration by method and route template.',
    '# TYPE vidyora_http_request_duration_seconds histogram');
  for (const [k, h] of hists) {
    const [method, route] = k.split('\t');
    let cum = 0;
    for (let i = 0; i < BUCKETS.length; i += 1) {
      cum += h.b[i];
      out.push(`vidyora_http_request_duration_seconds_bucket${labels({ method, route, le: BUCKETS[i] })} ${cum}`);
    }
    out.push(`vidyora_http_request_duration_seconds_bucket${labels({ method, route, le: '+Inf' })} ${h.n}`);
    out.push(`vidyora_http_request_duration_seconds_sum${labels({ method, route })} ${num(h.sum)}`);
    out.push(`vidyora_http_request_duration_seconds_count${labels({ method, route })} ${h.n}`);
  }

  // Load shedding / overload
  const o = overloadState();
  metric('vidyora_http_requests_in_flight', 'gauge', 'API requests currently being processed.', [[{}, o.inflight]]);
  metric('vidyora_http_heavy_requests_in_flight', 'gauge', 'Heavy API requests (uploads, exports, AI) in flight.', [[{}, o.heavy]]);
  metric('vidyora_load_shed_admit_ratio', 'gauge', 'Share of new non-critical API requests admitted (1 = no shedding).', [[{}, o.admit]]);
  metric('vidyora_load_shed_requests_total', 'counter', 'API requests rejected with 503 OVERLOADED, by reason.',
    Object.keys(o.shedByReason).length ? Object.entries(o.shedByReason).map(([reason, n]) => [{ reason }, n]) : [[{ reason: 'none' }, 0]]);
  metric('vidyora_request_deadline_exceeded_total', 'counter', 'Requests answered 503 because REQUEST_DEADLINE_MS passed.', [[{}, o.deadlineTotal]]);
  metric('vidyora_requests_abandoned_total', 'counter', 'Requests whose client disconnected before processing started.', [[{}, o.abandoned]]);
  metric('nodejs_eventloop_utilization', 'gauge', 'Event-loop utilisation over the last 250 ms window (0-1).', [[{}, o.elu]]);

  // Event loop lag since the previous scrape
  const q = (p) => loopDelay.percentile(p) / 1e9;
  metric('nodejs_eventloop_lag_seconds', 'gauge', 'Event-loop delay percentiles since the previous scrape.',
    [[{ quantile: '0.5' }, q(50)], [{ quantile: '0.9' }, q(90)], [{ quantile: '0.99' }, q(99)]]);
  metric('nodejs_eventloop_lag_max_seconds', 'gauge', 'Maximum event-loop delay since the previous scrape.', [[{}, loopDelay.max / 1e9]]);
  loopDelay.reset();

  // Process / memory
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  metric('process_cpu_seconds_total', 'counter', 'User + system CPU time.', [[{}, (cpu.user + cpu.system) / 1e6]]);
  metric('process_resident_memory_bytes', 'gauge', 'Resident set size.', [[{}, mem.rss]]);
  metric('process_start_time_seconds', 'gauge', 'Process start time (unix seconds).', [[{}, Math.round(Date.now() / 1000 - process.uptime())]]);
  metric('nodejs_heap_used_bytes', 'gauge', 'V8 heap in use.', [[{}, mem.heapUsed]]);
  metric('nodejs_heap_total_bytes', 'gauge', 'V8 heap allocated.', [[{}, mem.heapTotal]]);
  metric('nodejs_heap_limit_bytes', 'gauge', 'V8 heap size limit.', [[{}, v8.getHeapStatistics().heap_size_limit]]);
  metric('nodejs_external_memory_bytes', 'gauge', 'Memory of C++ objects bound to JS (buffers).', [[{}, mem.external]]);

  // Live (WebSocket signaling)
  const live = liveStats();
  metric('vidyora_ws_sockets', 'gauge', 'Open VIDYORA Live WebSocket connections on this instance.', [[{}, live.sockets]]);
  metric('vidyora_live_rooms', 'gauge', 'Live classrooms hosted by this instance.', [[{}, live.rooms]]);
  metric('vidyora_live_peers', 'gauge', 'Participants joined to live rooms on this instance.', [[{}, live.peers]]);

  // Background work
  const j = jobStats();
  metric('vidyora_jobs_queue_depth', 'gauge', 'Background jobs waiting (YouTube uploads …).', [[{}, j.queued]]);
  metric('vidyora_jobs_running', 'gauge', 'Background jobs running.', [[{}, j.running]]);
  metric('vidyora_jobs_total', 'counter', 'Background jobs by outcome.', [[{ outcome: 'completed' }, j.completed], [{ outcome: 'failed' }, j.failed], [{ outcome: 'refused' }, j.refused]]);
  const pw = passwordPoolStats();
  metric('vidyora_password_hash_queue_depth', 'gauge', 'bcrypt jobs waiting for a worker thread.', [[{}, pw.queued]]);
  metric('vidyora_password_hash_workers_busy', 'gauge', 'bcrypt worker threads busy.', [[{}, pw.busy]]);

  // Circuit breakers (outbound providers)
  const br = breakerStatus();
  metric('vidyora_circuit_breaker_state', 'gauge', 'Outbound circuit state: 0 closed, 1 half-open, 2 open.', br.map((b) => [{ name: b.name }, BREAKER_STATE[b.state] ?? 0]));
  metric('vidyora_circuit_breaker_consecutive_failures', 'gauge', 'Consecutive failures counted by the breaker.', br.map((b) => [{ name: b.name }, b.failures]));
  metric('vidyora_circuit_breaker_rejected_total', 'counter', 'Calls failed fast while the circuit was open.', br.map((b) => [{ name: b.name }, b.rejected || 0]));

  // Caches / rate limits / database
  metric('vidyora_public_cache_requests_total', 'counter', 'In-process /api/v1/public/* cache lookups.', [[{ result: 'hit' }, publicCacheStats.hits], [{ result: 'miss' }, publicCacheStats.misses]]);
  metric('vidyora_rate_limit_shared_store', 'gauge', '1 when rate limits use the shared SQLite store (multi-instance).', [[{}, rateLimitStoreKind() === 'sqlite' ? 1 : 0]]);
  metric('vidyora_db_size_bytes', 'gauge', 'SQLite database file sizes.', [[{ file: 'main' }, fileSize(config.dbPath)], [{ file: 'wal' }, fileSize(`${config.dbPath}-wal`)]]);

  return `${out.join('\n')}\n`;
}

/** GET /api/v1/metrics */
export function metricsHandler(req, res) {
  if (!isLocalScrape(req) && !tokenOk(req)) return fail(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);
  res.set('Cache-Control', 'no-store');
  return res.type('text/plain; version=0.0.4; charset=utf-8').send(renderMetrics());
}
