import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config/env.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true, mode: 0o700 });
const isNewDb = !fs.existsSync(config.dbPath);

export const db = new DatabaseSync(config.dbPath);
// §25: a freshly created database file is readable by the owner only (existing files keep their mode).
if (isNewDb) { try { fs.chmodSync(config.dbPath, 0o600); } catch { /* non-POSIX filesystem */ } }
// busy_timeout first: with several instances starting at once, even the WAL switch may have to wait for a lock.
db.exec(`PRAGMA busy_timeout = ${Number(process.env.DB_BUSY_TIMEOUT_MS) || 5000};`);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');
// §34: WAL + NORMAL is durable across process crashes (only an OS crash/power loss can lose the last commits) and
// avoids an fsync per commit. Bounded WAL growth; temp tables in memory.
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA temp_store = MEMORY;');
db.exec('PRAGMA journal_size_limit = 67108864;');

/** Run fn inside a transaction; rolls back on throw. Nested calls join the outer transaction. */
export function transaction(fn) {
  if (db.isTransaction) return fn();
  // §34: IMMEDIATE takes the write lock up front (waiting up to busy_timeout). A deferred BEGIN that later upgrades
  // to a write fails at once with SQLITE_BUSY when another process (multi-instance) committed in between.
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const one = (sql, ...params) => db.prepare(sql).get(...params);
export const all = (sql, ...params) => db.prepare(sql).all(...params);
export const run = (sql, ...params) => db.prepare(sql).run(...params);
