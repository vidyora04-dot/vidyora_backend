import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config/env.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true, mode: 0o700 });
const isNewDb = !fs.existsSync(config.dbPath);

export const db = new DatabaseSync(config.dbPath);
// §25: a freshly created database file is readable by the owner only (existing files keep their mode).
if (isNewDb) { try { fs.chmodSync(config.dbPath, 0o600); } catch { /* non-POSIX filesystem */ } }
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');

/** Run fn inside a transaction; rolls back on throw. Nested calls join the outer transaction. */
export function transaction(fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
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
