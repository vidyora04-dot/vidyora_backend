// §34.6 GET /api/v1/metrics: Prometheus format, access control (un-proxied loopback or METRICS_TOKEN), route-template
// labels without PII, shed/breaker/job/live/DB gauges.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const TOKEN = 'metrics-test-token-0123456789';
let s;
let admin;
let mods;
before(async () => {
  s = await startServer({ env: { METRICS_TOKEN: TOKEN, SHED_DISABLED: '0', SHED_ENABLED: '1', SHED_LAG_MS: '1000000', SHED_MAX_INFLIGHT: '100000', SHED_ELU: '2' } });
  admin = await s.as('admin@vidyora.local');
  mods = {
    overload: await import('../src/middleware/overload.js'),
    breaker: await import('../src/utils/circuitBreaker.js'),
    metrics: await import('../src/metrics.js'),
  };
});
after(() => s.close());

const scrape = (headers = {}) => fetch(`${s.base}/metrics`, { headers });
/** Parse exposition text into [{ name, labels, value }]. */
function parse(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-zA-Z_:][\w:]*)(\{(.*)\})? (\S+)$/.exec(line);
    assert.ok(m, `invalid exposition line: ${line}`);
    const labels = {};
    if (m[3]) for (const [, k, v] of m[3].matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[k] = v;
    out.push({ name: m[1], labels, value: Number(m[4]) });
  }
  return out;
}
const find = (rows, name, labels = {}) => rows.filter((r) => r.name === name && Object.entries(labels).every(([k, v]) => r.labels[k] === v));

test('loopback scrape: Prometheus text with every required family', async () => {
  const r = await scrape();
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const text = await r.text();
  const rows = parse(text);
  for (const name of ['vidyora_build_info', 'vidyora_http_requests_total', 'vidyora_http_request_duration_seconds_bucket',
    'nodejs_eventloop_lag_seconds', 'nodejs_eventloop_utilization', 'nodejs_heap_used_bytes', 'process_resident_memory_bytes',
    'vidyora_ws_sockets', 'vidyora_live_rooms', 'vidyora_jobs_queue_depth', 'vidyora_load_shed_requests_total',
    'vidyora_db_size_bytes', 'vidyora_http_requests_in_flight', 'vidyora_password_hash_queue_depth', 'vidyora_rate_limit_shared_store']) {
    assert.ok(find(rows, name).length, `missing ${name}`);
  }
  assert.ok(find(rows, 'vidyora_db_size_bytes', { file: 'main' })[0].value > 0);
  // Every family has HELP + TYPE.
  for (const fam of new Set(rows.map((x) => x.name.replace(/_(bucket|sum|count)$/, '')))) assert.match(text, new RegExp(`# TYPE ${fam} `));
});

test('route templates, not URLs: ids, query strings and emails never appear in labels', async () => {
  await admin.get('/batches/987654');
  await admin.get('/batches/987654');
  await s.client().get('/no-such-endpoint-xyz?email=leak.me@example.com&token=abc');
  await fetch(`${s.origin}/`);
  const text = await (await scrape()).text();
  for (const leak of ['987654', 'leak.me', 'example.com', 'no-such-endpoint-xyz', 'token=abc', 'admin@vidyora.local']) {
    assert.ok(!text.includes(leak), `metrics leaked "${leak}"`);
  }
  const rows = parse(text);
  const byId = find(rows, 'vidyora_http_requests_total', { method: 'GET', route: '/api/v1/batches/:id', status: '404' });
  assert.equal(byId.length, 1);
  assert.ok(byId[0].value >= 2);
  assert.ok(find(rows, 'vidyora_http_requests_total', { route: '(unmatched)', status: '404' }).length);
  assert.ok(find(rows, 'vidyora_http_requests_total', { route: '(static)' }).length);
  // Histogram: cumulative buckets, +Inf == count.
  const b = find(rows, 'vidyora_http_request_duration_seconds_bucket', { method: 'GET', route: '/api/v1/batches/:id' });
  const vals = b.map((x) => x.value);
  assert.deepEqual(vals, [...vals].sort((x, y) => x - y), 'buckets are cumulative');
  const inf = b.find((x) => x.labels.le === '+Inf').value;
  assert.equal(inf, find(rows, 'vidyora_http_request_duration_seconds_count', { method: 'GET', route: '/api/v1/batches/:id' })[0].value);
  assert.ok(b.some((x) => x.labels.le === '0.3') && b.some((x) => x.labels.le === '0.5'), 'SLO buckets present');
});

test('access control: proxied loopback requests need the token; wrong/short tokens get a plain 404', async () => {
  const proxied = await scrape({ 'x-forwarded-for': '203.0.113.9' });
  assert.equal(proxied.status, 404);
  const body = await proxied.json();
  assert.equal(body.error.code, 'NOT_FOUND');
  assert.equal((await scrape({ 'x-real-ip': '203.0.113.9' })).status, 404);
  assert.equal((await scrape({ forwarded: 'for=203.0.113.9' })).status, 404);
  assert.equal((await scrape({ 'x-forwarded-for': '1.2.3.4', authorization: 'Bearer wrong-token-0123456789' })).status, 404);
  assert.equal((await scrape({ 'x-forwarded-for': '1.2.3.4', authorization: `Basic ${TOKEN}` })).status, 404);
  const ok = await scrape({ 'x-forwarded-for': '1.2.3.4', authorization: `Bearer ${TOKEN}` });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /vidyora_build_info/);

  // A short METRICS_TOKEN is ignored (token access disabled).
  const prev = process.env.METRICS_TOKEN;
  process.env.METRICS_TOKEN = 'short';
  try {
    assert.equal((await scrape({ 'x-forwarded-for': '1.2.3.4', authorization: 'Bearer short' })).status, 404);
  } finally { process.env.METRICS_TOKEN = prev; }

  const { isLocalScrape } = mods.metrics;
  const fake = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.equal(isLocalScrape(fake('::ffff:127.0.0.1')), true);
  assert.equal(isLocalScrape(fake('::1')), true);
  assert.equal(isLocalScrape(fake('10.0.0.5')), false);
  assert.equal(isLocalScrape(fake('172.17.0.1')), false, 'docker bridge gateway is not loopback');
  assert.equal(isLocalScrape(fake('127.0.0.1', { 'x-forwarded-for': '127.0.0.1' })), false);
});

test('shed requests are counted (route "(shed)"), and /metrics itself is never shed', async () => {
  const { _setOverloadForTest } = mods.overload;
  _setOverloadForTest({ shedding: true, admit: 0 });
  let shed;
  let m;
  try {
    shed = await admin.get('/batches');
    m = await scrape();
  } finally {
    _setOverloadForTest({ shedding: false, admit: 1 });
  }
  assert.equal(shed.status, 503);
  assert.equal(m.status, 200, 'metrics are critical (monitoring during overload)');
  const rows = parse(await m.text());
  const byReason = find(rows, 'vidyora_load_shed_requests_total');
  assert.ok(byReason.reduce((a, x) => a + x.value, 0) >= 1);
  assert.ok(find(rows, 'vidyora_http_requests_total', { route: '(shed)', status: '503' }).length);
});

test('circuit breaker states are exported (0 closed, 2 open)', async () => {
  const cb = mods.breaker.breaker('metrics-test', { failureThreshold: 1, resetMs: 60_000, timeoutMs: 50 });
  let rows = parse(await (await scrape()).text());
  assert.equal(find(rows, 'vidyora_circuit_breaker_state', { name: 'metrics-test' })[0].value, 0);
  await assert.rejects(cb.call(() => Promise.reject(new Error('down'))));
  await assert.rejects(cb.call(async () => 'x'), (e) => e.code === 'SERVICE_UNAVAILABLE');
  rows = parse(await (await scrape()).text());
  assert.equal(find(rows, 'vidyora_circuit_breaker_state', { name: 'metrics-test' })[0].value, 2);
  assert.equal(find(rows, 'vidyora_circuit_breaker_rejected_total', { name: 'metrics-test' })[0].value, 1);
  // Registered providers appear too (smtp is created when the mailer module loads).
  assert.ok(find(rows, 'vidyora_circuit_breaker_state', { name: 'smtp' }).length);
});
