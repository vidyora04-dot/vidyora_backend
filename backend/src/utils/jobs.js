// Tiny in-process background job queue (one job at a time, FIFO). Jobs are async functions; failures are logged
// (message only — job code must never put secrets into error messages) and never crash the process.
// State that must survive a restart lives in the DB (e.g. recordings.youtube_status) and is re-enqueued at boot.

const queue = [];
const keys = new Set();
let running = false;
let idleWaiters = [];

function settleIdle() {
  if (running || queue.length) return;
  const w = idleWaiters;
  idleWaiters = [];
  for (const resolve of w) resolve();
}

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const job = queue.shift();
    try {
      await job.fn();
    } catch (err) {
      console.error(`[jobs] ${job.name} failed:`, String(err?.message || err).slice(0, 300));
    } finally {
      if (job.key) keys.delete(job.key);
    }
  }
  running = false;
  settleIdle();
}

/**
 * enqueue(name, fn, { key }) — a job with a key that is already queued/running is not added twice.
 * Returns true when queued.
 */
const MAX_QUEUE = Number(process.env.JOBS_MAX_QUEUE) || 1000; // §34 bounded: beyond this, new jobs are refused (DB state lets them resume later)

export function enqueue(name, fn, { key } = {}) {
  if (key && keys.has(key)) return false;
  if (queue.length >= MAX_QUEUE) return false;
  if (key) keys.add(key);
  queue.push({ name, fn, key });
  setImmediate(pump);
  return true;
}

/** Resolves when the queue is empty and nothing is running (used by tests and graceful shutdown). */
export function idle() {
  if (!running && !queue.length) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

export const pending = () => queue.length + (running ? 1 : 0);
