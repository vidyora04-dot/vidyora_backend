import { config } from './config/env.js';
import { migrate } from './db/migrate.js';
import { db } from './db/connection.js';
import { createApp } from './app.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { assertNoDemoAccounts } from './utils/bootstrap.js';
import { flushMail } from './utils/mailer.js';

migrate();

// v5 §28.2: production never runs with demo passwords (unless ALLOW_DEMO_ACCOUNTS=1).
try {
  assertNoDemoAccounts();
} catch (err) {
  console.error(`\n${err.message}\n`);
  try { db.close(); } catch { /* ignore */ }
  process.exit(1);
}

const app = createApp();
const server = app.listen(config.port, () => {
  const base = `http://localhost:${config.port}`;
  console.log(`\nVIDYORA server running (${config.env})`);
  console.log(`  Website : ${base}/`);
  console.log(`  Portal  : ${base}/portal/`);
  console.log(`  API     : ${base}/api/v1  (health: ${base}/api/v1/health)\n`);
});

if (config.env !== 'test') startScheduler(); // v3: class reminders + test auto-close (src/scheduler.js)

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${config.port} is already in use. Stop the other process or set PORT in backend/.env.`);
  else console.error(err);
  process.exit(1);
});

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down…`);
  stopScheduler();
  server.close(async () => {
    await Promise.race([flushMail(), new Promise((r) => { setTimeout(r, 3000).unref(); })]); // v5: let in-flight mails finish
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
  server.closeIdleConnections?.(); // keep-alive sockets must not hold the shutdown open
  setTimeout(() => {
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  }, 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
