import { config } from './config/env.js';
import { migrate } from './db/migrate.js';
import { db } from './db/connection.js';
import { createApp } from './app.js';
import { startScheduler, stopScheduler } from './scheduler.js';

migrate();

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
  server.close(() => {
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
