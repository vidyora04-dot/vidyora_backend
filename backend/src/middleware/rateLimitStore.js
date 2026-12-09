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

/**
 * §34.x Write-batched shared store for HIGH-VOLUME, coarse budgets (the global API limiter: 2000 / 15 min).
 * The exact store above does one UPSERT per request; with 4 instances that is ~1 000 cross-process write locks per
 * second, and SQLite's busy wait runs ON the event loop (measured: lag spikes → load shedding at 40–65 % CPU).
 * This store counts in memory and merges the deltas into the same `rate_limits` table once per `RATE_LIMIT_FLUSH_MS`
 * (default 1000) in ONE transaction per instance; every flush returns the global totals. Accuracy: a client can exceed
 * the budget by at most what it sends to the other instances within one flush interval — irrelevant for a
 * 2000-request budget, which is why the security limiters (login, reset, register …) keep the exact store.
 */
export class BatchedSqliteRateLimitStore {
  constructor(prefix, { flushMs = Number(process.env.RATE_LIMIT_FLUSH_MS) || 1000 } = {}) {
    this.prefix = `${prefix}:`;
    this.localKeys = false;
    this.flushMs = flushMs;
    this.entries = new Map(); // key → { shared, pending, resetAt }
    this.timer = null;
  }

  init(options) {
    this.windowMs = options.windowMs;
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), this.flushMs);
      this.timer.unref();
    }
  }

  entry(key, now) {
    let e = this.entries.get(key);
    if (e && e.resetAt <= now) { this.entries.delete(key); e = null; }
    if (!e) {
      // First sight in this process (or new window): start from the shared count (a WAL read never blocks writers).
      let r;
      try { r = db.prepare('SELECT hits, reset_at FROM rate_limits WHERE key = ? AND reset_at > ?').get(this.prefix + key, now); } catch { r = null; }
      e = { shared: r?.hits ?? 0, pending: 0, resetAt: r?.reset_at ?? now + this.windowMs };
      this.entries.set(key, e);
    }
    return e;
  }

  async get(key) {
    const now = Date.now();
    const e = this.entry(key, now);
    return { totalHits: e.shared + e.pending, resetTime: new Date(e.resetAt) };
  }

  async increment(key) {
    const now = Date.now();
    const e = this.entry(key, now);
    e.pending += 1;
    return { totalHits: e.shared + e.pending, resetTime: new Date(e.resetAt) };
  }

  async decrement(key) {
    const e = this.entries.get(key);
    if (e) e.pending -= 1;
  }

  async resetKey(key) {
    this.entries.delete(key);
    try { db.prepare('DELETE FROM rate_limits WHERE key = ?').run(this.prefix + key); } catch { /* next flush */ }
  }

  /** Merge pending deltas into the shared table (one transaction) and refresh the global totals. */
  flush(now = Date.now()) {
    const dirty = [];
    for (const [key, e] of this.entries) {
      if (e.resetAt <= now) { this.entries.delete(key); continue; }
      if (e.pending !== 0) dirty.push([key, e]);
    }
    if (!dirty.length) return 0;
    const up = db.prepare(`
      INSERT INTO rate_limits (key, hits, reset_at) VALUES (?, MAX(?, 0), ?)
      ON CONFLICT(key) DO UPDATE SET
        hits     = MAX(CASE WHEN rate_limits.reset_at <= ? THEN 0 ELSE rate_limits.hits END + ?, 0),
        reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
      RETURNING hits, reset_at`);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [key, e] of dirty) {
          const r = up.get(this.prefix + key, e.pending, e.resetAt, now, e.pending, now);
          e.shared = r.hits;
          e.resetAt = r.reset_at;
          e.pending = 0;
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
        throw err; // pending deltas are kept for the next attempt
      }
    } catch {
      return -1; // busy / closed: pending deltas are retried on the next tick
    }
    return dirty.length;
  }
}
