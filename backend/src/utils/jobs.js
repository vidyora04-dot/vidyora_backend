// Tiny in-process background job queue (FIFO per lane, one job at a time per lane). Jobs are async functions; failures
// are logged (message only — job code must never put secrets into error messages) and never crash the process.
// State that must survive a restart lives in the DB (e.g. recordings.youtube_status) and is re-enqueued at boot.
// §34: jobs run on the primary instance only (src/utils/instance.js); stats feed GET /api/v1/metrics.
// §38: lanes ('default' = YouTube uploads, 'meetings', 'imports') run independently, so a long YouTube upload never
// delays creating a Zoom meeting, and a recording download never delays either.
import { logger } from './logger.js';

const lanes = new Map(); // name → { queue: [], running: false }
const keys = new Set();
let idleWaiters = [];
const counters = { completed: 0, failed: 0, refused: 0 };

const laneOf = (name) => {
  if (!lanes.has(name)) lanes.set(name, { queue: [], running: false });
  return lanes.get(name);
};
const busy = () => [...lanes.values()].some((l) => l.running || l.queue.length);

function settleIdle() {
  if (busy()) return;
  const w = idleWaiters;
  idleWaiters = [];
  for (const resolve of w) resolve();
}

async function pump(lane) {
  if (lane.running) return;
  lane.running = true;
  while (lane.queue.length) {
    const job = lane.queue.shift();
    try {
      await job.fn();
      counters.completed += 1;
    } catch (err) {
      counters.failed += 1;
      logger.error('job failed', { job: job.name, error: { name: err?.name, message: String(err?.message || err).slice(0, 300) } });
    } finally {
      if (job.key) keys.delete(job.key);
    }
  }
  lane.running = false;
  settleIdle();
}

/**
 * enqueue(name, fn, { key, lane }) — a job with a key that is already queued/running is not added twice.
 * Returns true when queued.
 */
const MAX_QUEUE = Number(process.env.JOBS_MAX_QUEUE) || 1000; // §34 bounded: beyond this, new jobs are refused (DB state lets them resume later)

export function enqueue(name, fn, { key, lane = 'default' } = {}) {
  if (key && keys.has(key)) return false;
  const l = laneOf(lane);
  if (l.queue.length >= MAX_QUEUE) { counters.refused += 1; return false; }
  if (key) keys.add(key);
  l.queue.push({ name, fn, key });
  setImmediate(() => pump(l));
  return true;
}

/** Resolves when every lane is empty and nothing is running (used by tests and graceful shutdown). */
export function idle() {
  if (!busy()) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

export const isQueued = (key) => keys.has(key);
const sum = (f) => [...lanes.values()].reduce((n, l) => n + f(l), 0);
export const pending = () => sum((l) => l.queue.length + (l.running ? 1 : 0));
export const jobStats = () => ({ queued: sum((l) => l.queue.length), running: sum((l) => (l.running ? 1 : 0)), ...counters });
