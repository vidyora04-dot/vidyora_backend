// §34 password hashing off the event loop. bcryptjs is pure JS: one cost-10 hash/compare blocks the thread for ~50–100 ms,
// so a burst of logins would stall every other request. This pool runs them on worker threads instead.
//   await hashPassword(plain [, cost])   → bcrypt hash ($2b$, same format as before — existing hashes stay valid)
//   await verifyPassword(plain, hash)    → boolean (false for a malformed hash)
// Env: PASSWORD_WORKERS (default: CPU count − 1, 1..4), PASSWORD_QUEUE_MAX (default 256 queued jobs → 503 OVERLOADED).
// Falls back to the synchronous implementation if worker threads cannot start.
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import bcrypt from 'bcryptjs';
import { ApiError } from './ApiError.js';
import { logger } from './logger.js';

export const BCRYPT_COST = 10;
const SIZE = Math.max(1, Math.min(4, Number(process.env.PASSWORD_WORKERS) || (os.availableParallelism?.() ?? os.cpus().length) - 1));
const QUEUE_MAX = Number(process.env.PASSWORD_QUEUE_MAX) || 256;

const workers = []; // { w, busy: job|null }
const queue = [];
let seq = 0;
let broken = false;
let crashes = 0; // unexpected worker exits; after 5 the pool gives up and hashes on the main thread

function spawn() {
  const w = new Worker(new URL('./passwordHasher.worker.js', import.meta.url));
  const slot = { w, busy: null };
  w.unref(); // an idle pool never keeps the process alive
  w.on('message', ({ id, result, error }) => {
    const job = slot.busy;
    slot.busy = null;
    if (job && job.id === id) (error ? job.reject(new Error(error)) : job.resolve(result));
    pump();
  });
  // A crashed worker ('error' then 'exit') or one that exits on its own (OOM, terminate()) must not strand its job:
  // the job is finished on the main thread and the slot replaced. 'exit' always fires, so it does the cleanup once.
  w.on('error', (err) => { logger.error('password worker crashed', { error: err }); });
  w.on('exit', (code) => {
    const i = workers.indexOf(slot);
    if (i < 0) return; // pool closed (closePasswordPool) — nothing to recover
    workers.splice(i, 1);
    const job = slot.busy;
    slot.busy = null;
    crashes += 1;
    if (crashes >= 5 && !broken) { broken = true; logger.error('password workers keep exiting; hashing on the main thread from now on'); }
    if (job) { logger.warn('password worker exited during a job; finishing it on the main thread', { code }); runSync(job); }
    pump();
  });
  workers.push(slot);
  return slot;
}

function runSync(job) {
  try {
    job.resolve(job.op === 'hash' ? bcrypt.hashSync(job.plain, job.cost) : safeCompare(job.plain, job.hash));
  } catch (err) { job.reject(err); }
}
const safeCompare = (plain, hash) => { try { return bcrypt.compareSync(plain, hash); } catch { return false; } };

function pump() {
  while (queue.length) {
    let slot = workers.find((s) => !s.busy);
    if (!slot && workers.length < SIZE && !broken) {
      try { slot = spawn(); } catch (err) { broken = true; logger.warn('password workers unavailable, using main thread', { error: err }); }
    }
    if (!slot) {
      if (broken && !workers.length) runSync(queue.shift());
      else return;
      continue;
    }
    const job = queue.shift();
    slot.busy = job;
    slot.w.ref(); // keep the process alive while a job runs
    slot.w.postMessage({ id: job.id, op: job.op, plain: job.plain, hash: job.hash, cost: job.cost });
    // Unref only if the slot is idle by then: the message handler may already have handed it the next job.
    const done = () => { if (!slot.busy) slot.w.unref(); };
    job.promise.then(done, done);
  }
}

function submit(op, fields) {
  if (queue.length >= QUEUE_MAX) {
    return Promise.reject(new ApiError('OVERLOADED', 'The server is very busy right now. Please retry in a few seconds.'));
  }
  const job = { id: ++seq, op, ...fields };
  job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
  queue.push(job);
  pump();
  return job.promise;
}

export const hashPassword = (plain, cost = BCRYPT_COST) => submit('hash', { plain: String(plain), cost });
export const verifyPassword = (plain, hash) => (typeof hash === 'string' && hash.startsWith('$2')
  ? submit('compare', { plain: String(plain), hash }).catch((err) => { if (err instanceof ApiError) throw err; return false; })
  : Promise.resolve(false));
export const passwordPoolStats = () => ({ size: SIZE, broken, crashes, workers: workers.length, busy: workers.filter((s) => s.busy).length, queued: queue.length });

/** Graceful shutdown. */
export async function closePasswordPool() {
  const all = workers.splice(0); // removed first: their 'exit' events must not respawn or re-run jobs
  await Promise.allSettled(all.map((s) => s.w.terminate()));
}

/** Tests: simulate a worker dying (OOM/crash) — terminates a busy worker without removing it from the pool. */
export function _terminateBusyWorkerForTest() {
  const slot = workers.find((s) => s.busy);
  if (slot) slot.w.terminate();
  return !!slot;
}
