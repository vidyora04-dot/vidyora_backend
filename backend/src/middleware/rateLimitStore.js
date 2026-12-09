// §34 express-rate-limit store backed by the shared SQLite DB (table rate_limits, migrate-v6), so N app instances on one
// host enforce ONE budget per key instead of N. Enabled with RATE_LIMIT_STORE=sqlite (docker-compose with replicas sets
// it); the default in-memory store is used otherwise (single instance: zero extra writes per request).
// Each increment is one atomic UPSERT … RETURNING (no read-modify-write race between processes).
import { db } from '../db/connection.js';

export class SqliteRateLimitStore {
  constructor(prefix) {
    this.prefix = `${prefix}:`;
    this.localKeys = false; // shared across processes
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  // Statements are prepared lazily: express-rate-limit calls init() when src/middleware/rateLimiters.js is imported,
  // which (src/server.js → app.js) happens BEFORE migrate() has created the rate_limits table on a fresh database.
  get stmts() {
    if (!this._stmts) {
      this._stmts = {
        upsert: db.prepare(`
      INSERT INTO rate_limits (key, hits, reset_at) VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        hits     = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.hits + 1 END,
        reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
      RETURNING hits, reset_at`),
        dec: db.prepare('UPDATE rate_limits SET hits = MAX(hits - 1, 0) WHERE key = ?'),
        del: db.prepare('DELETE FROM rate_limits WHERE key = ?'),
        read: db.prepare('SELECT hits, reset_at FROM rate_limits WHERE key = ? AND reset_at > ?'),
      };
    }
    return this._stmts;
  }

  async get(key) {
    const r = this.stmts.read.get(this.prefix + key, Date.now());
    return r ? { totalHits: r.hits, resetTime: new Date(r.reset_at) } : undefined;
  }

  async increment(key) {
    const now = Date.now();
    const r = this.stmts.upsert.get(this.prefix + key, now + this.windowMs, now, now);
    return { totalHits: r.hits, resetTime: new Date(r.reset_at) };
  }

  async decrement(key) { this.stmts.dec.run(this.prefix + key); }

  async resetKey(key) { this.stmts.del.run(this.prefix + key); }
}

/** Expired rows are purged by the primary's scheduler tick (see purgeRateLimits). */
export function purgeRateLimits(now = Date.now()) {
  return Number(db.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').run(now).changes);
}

export const rateLimitInstances = () => Math.max(1, Math.floor(Number(process.env.RATE_LIMIT_INSTANCES)) || 1);

/** 'sqlite' | 'memory' — see the header comment. Unknown values fall back to the default rule. */
export function rateLimitStoreKind() {
  const v = String(process.env.RATE_LIMIT_STORE || '').trim().toLowerCase();
  if (v === 'sqlite' || v === 'memory') return v;
  return rateLimitInstances() > 1 ? 'sqlite' : 'memory';
}
export const useSharedStore = () => rateLimitStoreKind() === 'sqlite';
