import { readFileSync } from 'node:fs';
import { db } from './db/connection.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** GET /health → { status, db, version, time } (top-level + data, contract-compatible); 503 if the DB check fails. */
export function healthHandler(req, res) {
  let dbStatus = 'ok';
  try { db.prepare('SELECT 1').get(); } catch { dbStatus = 'error'; }
  const body = { status: dbStatus === 'ok' ? 'ok' : 'degraded', db: dbStatus, version, time: new Date().toISOString() };
  res.status(dbStatus === 'ok' ? 200 : 503).json({ ...body, success: dbStatus === 'ok', data: body });
}
