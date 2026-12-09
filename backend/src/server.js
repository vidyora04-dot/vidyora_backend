import { config } from './config/env.js';
import { migrate } from './db/migrate.js';
import { db } from './db/connection.js';
import { createApp } from './app.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { assertNoDemoAccounts } from './utils/bootstrap.js';
import { flushMail } from './utils/mailer.js';
import { idle as jobsIdle } from './utils/jobs.js';
import { logger } from './utils/logger.js';
import { setDraining } from './health.js';
import { isPrimary } from './realtime.js';
import { closePasswordPool } from './utils/passwordHasher.js';
import { stopOverloadMonitor } from './middleware/overload.js';

const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
// §34 timeouts (env-tunable). keepAlive must outlive the reverse proxy's upstream idle timeout (nginx: 60 s).
const TIMEOUTS = {
  headers: num(process.env.HEADERS_TIMEOUT_MS, 20_000), // slowloris: full headers within 20 s
  request: num(process.env.REQUEST_TIMEOUT_MS, 300_000), // whole request body (25 MB uploads on slow links)
  keepAlive: num(process.env.KEEP_ALIVE_TIMEOUT_MS, 65_000),
  idleSocket: num(process.env.SOCKET_IDLE_TIMEOUT_MS, 120_000), // no bytes either way for 2 min → closed
  shutdown: num(process.env.SHUTDOWN_TIMEOUT_MS, 10_000), // drain budget on SIGTERM
};

const closeDb = () => {
  try { db.exec('PRAGMA optimize'); } catch { /* closed */ }
  try { db.close(); } catch { /* already closed */ }
};

/** Several instances may start together: a lock held by another instance's migration is retried, not fatal. */
function migrateWithRetry(attempts = 10) {
  for (let i = 1; ; i += 1) {
    try { return migrate(); } catch (err) {
      if (i >= attempts || !/locked|busy/i.test(String(err.message))) throw err;
      logger.warn('migration waiting for a database lock', { attempt: i });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500 * i); // synchronous back-off before listening
    }
  }
}

try {
  migrateWithRetry();
  // v5 §28.2: production never runs with demo passwords (unless ALLOW_DEMO_ACCOUNTS=1).
  assertNoDemoAccounts();
} catch (err) {
  logger.error('startup aborted', { error: { name: err.name, message: err.message } });
  if (!process.env.LOG_FORMAT && config.isProd) process.stderr.write(`\n${err.message}\n\n`);
  closeDb();
  process.exit(1);
}

const app = createApp();
const server = app.listen(config.port, () => {
  const base = `http://localhost:${config.port}`;
  logger.info('server listening', { env: config.env, port: config.port, role: isPrimary() ? 'primary' : 'worker', pid: process.pid });
  if (config.isDev) {
    console.log(`\nVIDYORA server running (${config.env})`);
    console.log(`  Website : ${base}/`);
    console.log(`  Portal  : ${base}/portal/`);
    console.log(`  API     : ${base}/api/v1  (health: ${base}/api/v1/health, ready: ${base}/api/v1/health/ready)\n`);
  }
});
server.headersTimeout = TIMEOUTS.headers;
server.requestTimeout = TIMEOUTS.request;
server.keepAliveTimeout = TIMEOUTS.keepAlive;
server.timeout = TIMEOUTS.idleSocket;

// v3 scheduler (reminders, test auto-close, purges) — §34: primary instance only.
if (config.env !== 'test' && isPrimary()) startScheduler();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') logger.error(`Port ${config.port} is already in use. Stop the other process or set PORT in backend/.env.`);
  else logger.error('server error', { error: err });
  process.exit(1);
});

// ---------- §34 graceful shutdown ----------
// 1. readiness → 503 (load balancer stops sending)  2. stop schedulers, stop accepting connections
// 3. live WebSockets get close code 1001 "going away" (clients reconnect to another instance)
// 4. in-flight requests, mails and background jobs drain within SHUTDOWN_TIMEOUT_MS  5. close the DB, exit.
let shuttingDown = false;
async function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutdown started', { reason, timeout_ms: TIMEOUTS.shutdown });
  setDraining(true);
  stopScheduler();
  stopOverloadMonitor();

  const hardStop = setTimeout(() => {
    logger.warn('shutdown timeout: closing remaining connections');
    server.closeAllConnections?.();
    for (const ws of server.__vidyoraLive?.clients || []) ws.terminate();
    closeDb();
    process.exit(exitCode);
  }, TIMEOUTS.shutdown);
  hardStop.unref();

  for (const ws of server.__vidyoraLive?.clients || []) {
    try { ws.close(1001, 'SERVER_SHUTDOWN'); } catch { /* already closing */ }
  }
  const httpClosed = new Promise((resolve) => { server.close(resolve); });
  server.closeIdleConnections?.(); // idle keep-alive sockets must not hold the shutdown open
  const idleTimer = setInterval(() => server.closeIdleConnections?.(), 250); // sockets that finish a request later
  idleTimer.unref();

  await httpClosed;
  clearInterval(idleTimer);
  await Promise.race([Promise.all([flushMail(), jobsIdle()]), new Promise((r) => { setTimeout(r, Math.max(500, TIMEOUTS.shutdown - 1000)).unref(); })]);
  await closePasswordPool().catch(() => {});
  closeDb();
  logger.info('shutdown complete', { reason });
  process.exit(exitCode);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ---------- §34 crash safety ----------
// A programming error leaves the process in an unknown state: log it (with the request id when one is active),
// drain what can be drained and exit non-zero; the supervisor (docker restart policy / systemd) restarts it.
// SQLite transactions are atomic, so an interrupted request never leaves a partial write behind.
process.on('uncaughtException', (err) => {
  logger.error('uncaught exception — exiting', { error: { name: err?.name, message: err?.message, code: err?.code, stack: err?.stack } });
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled promise rejection — exiting', { error: { name: reason?.name, message: String(reason?.message ?? reason), code: reason?.code, stack: reason?.stack } });
  shutdown('unhandledRejection', 1);
});
