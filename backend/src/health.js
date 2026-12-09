import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { db } from './db/connection.js';
import { config } from './config/env.js';
import { SCHEMA_VERSION } from './db/migrate-v6.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** Set by src/server.js when a shutdown starts: readiness turns 503 so a load balancer stops routing here. */
let draining = false;
export const setDraining = (v = true) => { draining = v; };
export const isDraining = () => draining;

/** GET /health (liveness) → { status, db, version, time } (top-level + data, contract-compatible); 503 if the DB check fails. */
export function healthHandler(req, res) {
  let dbStatus = 'ok';
  try { db.prepare('SELECT 1').get(); } catch { dbStatus = 'error'; }
  const body = { status: dbStatus === 'ok' ? 'ok' : 'degraded', db: dbStatus, version, time: new Date().toISOString() };
  res.status(dbStatus === 'ok' ? 200 : 503).json({ ...body, success: dbStatus === 'ok', data: body });
}

function checkDb() {
  try {
    // A real (tiny) write proves the file, WAL and lock are usable — not just readable.
    db.prepare('INSERT INTO health_probe (id, at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at')
      .run(new Date().toISOString());
    return 'ok';
  } catch (err) {
    return `error: ${String(err.code || err.message).slice(0, 80)}`;
  }
}

function checkMigrations() {
  try {
    const v = db.prepare('PRAGMA user_version').get().user_version;
    return v >= SCHEMA_VERSION ? 'ok' : `error: schema ${v} < ${SCHEMA_VERSION}`;
  } catch {
    return 'error: unreadable';
  }
}

function checkUploads() {
  const probe = path.join(config.uploadsDir, `.ready-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(probe, 'ok', { mode: 0o600 });
    fs.rmSync(probe, { force: true });
    return 'ok';
  } catch (err) {
    return `error: ${err.code || 'not writable'}`;
  }
}

/**
 * GET /health/ready (readiness) → 200 { status:'ready', checks:{db, migrations, uploads} } or
 * 503 { status:'not_ready', checks } when any check fails or the process is shutting down. No secrets/paths in output.
 */
export function readyHandler(req, res) {
  const checks = { db: checkDb(), migrations: checkMigrations(), uploads: checkUploads() };
  if (draining) checks.shutdown = 'draining';
  const ok = !draining && Object.values(checks).every((v) => v === 'ok');
  const body = { status: ok ? 'ready' : 'not_ready', checks, version, instance: process.env.INSTANCE_ID || undefined, time: new Date().toISOString() };
  res.status(ok ? 200 : 503).json({ ...body, success: ok, data: body });
}
