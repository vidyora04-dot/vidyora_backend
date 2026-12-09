// v5 §28.2 safe bootstrap: production refuses to start while a likely demo account still uses the demo password.
import bcrypt from 'bcryptjs';
import { db } from '../db/connection.js';
import { config } from '../config/env.js';

export const DEMO_PASSWORD = 'Vidyora@123';

/**
 * Accounts that still accept the demo password. Checked: every seeded demo address (*@vidyora.local, *@example.in)
 * plus every staff account (super_admin, admin, teacher). bcrypt is slow, so each distinct hash is compared once
 * (the seed gives all demo users the same hash → one comparison for a seeded database).
 */
export function findDemoPasswordAccounts() {
  const rows = db.prepare(`
    SELECT u.email, u.password_hash FROM users u JOIN roles r ON r.id = u.role_id
    WHERE u.email LIKE '%@vidyora.local' OR u.email LIKE '%@example.in' OR r.key IN ('super_admin', 'admin', 'teacher')
    -- Deterministic, most privileged first (the message lists only 10; index changes must not reorder it).
    ORDER BY CASE r.key WHEN 'super_admin' THEN 0 WHEN 'admin' THEN 1 WHEN 'teacher' THEN 2 ELSE 3 END, u.id`).all();
  const verdict = new Map();
  const out = [];
  for (const r of rows) {
    if (!verdict.has(r.password_hash)) {
      let match = false;
      try { match = bcrypt.compareSync(DEMO_PASSWORD, r.password_hash); } catch { /* malformed hash */ }
      verdict.set(r.password_hash, match);
    }
    if (verdict.get(r.password_hash)) out.push(r.email);
  }
  return out;
}

/** Throws (with an operator-friendly message) in production when demo passwords are still active. */
export function assertNoDemoAccounts() {
  if (!config.isProd || config.allowDemoAccounts) return;
  const found = findDemoPasswordAccounts();
  if (!found.length) return;
  const list = found.slice(0, 10).join(', ') + (found.length > 10 ? `, … (${found.length} in total)` : '');
  throw new Error(
    `Refusing to start in production: ${found.length} account(s) still use the demo password "${DEMO_PASSWORD}": ${list}.\n`
    + '  Change their passwords or remove/suspend the demo accounts (Admin → Users), create a real super admin with\n'
    + '  "npm run create-admin -- --email you@example.com --name \\"Your Name\\"", or — for a demo server only — set ALLOW_DEMO_ACCOUNTS=1.',
  );
}
