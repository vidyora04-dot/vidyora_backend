// v5 §28.2: create (or promote) a super admin.
//   npm run create-admin -- --email you@example.com --name "Your Name" [--phone "+91 98xxx xxxxx"]
// Password: env ADMIN_PASSWORD, else a hidden prompt (interactive terminal only). Same policy as registration
// (≥ 8 chars, a letter and a number); the demo password is refused. The password is never printed or logged.
// An existing account with that email is promoted to super_admin, re-activated and gets the new password
// (all its sessions end).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { db, transaction } from './connection.js';
import { migrate } from './migrate.js';
import { email as emailSchema, name as nameSchema, phone as phoneSchema, password as passwordSchema } from '../utils/schemas.js';
import { hashPassword } from '../modules/auth/auth.service.js';
import { DEMO_PASSWORD } from '../utils/bootstrap.js';
import { nowIso } from '../utils/sql.js';

const USAGE = 'Usage: npm run create-admin -- --email you@example.com --name "Your Name" [--phone "+91 98100 00000"]\n'
  + '       Password from ADMIN_PASSWORD, or typed at the hidden prompt.';

/** Hidden terminal prompt (no echo). */
function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const done = (err) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stdout.write('\n');
      if (err) reject(err); else resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done();
        if (ch === '\u0003') return done(new Error('Cancelled'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
      return undefined;
    };
    stdin.on('data', onData);
  });
}

export function upsertSuperAdmin({ email, name, phone = null, password }) {
  const role = db.prepare("SELECT id FROM roles WHERE key = 'super_admin'").get();
  if (!role) throw new Error('Roles are missing — migration failed?');
  const hash = hashPassword(password);
  return transaction(() => {
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      db.prepare(`UPDATE users SET name = ?, phone = COALESCE(?, phone), password_hash = ?, role_id = ?, status = 'active',
                  token_version = token_version + 1, failed_logins = 0, failed_window_start = NULL, locked_until = NULL,
                  updated_at = ? WHERE id = ?`).run(name, phone, hash, role.id, nowIso(), existing.id);
      db.prepare('INSERT INTO audit_logs (user_id, action, entity, entity_id, meta) VALUES (NULL, ?, ?, ?, ?)')
        .run('user.promote.cli', 'user', existing.id, JSON.stringify({ email, role: 'super_admin' }));
      return { id: existing.id, created: false };
    }
    const res = db.prepare('INSERT INTO users (name, email, phone, password_hash, role_id) VALUES (?, ?, ?, ?, ?)')
      .run(name, email, phone, hash, role.id);
    const id = Number(res.lastInsertRowid);
    db.prepare('INSERT INTO audit_logs (user_id, action, entity, entity_id, meta) VALUES (NULL, ?, ?, ?, ?)')
      .run('user.create.cli', 'user', id, JSON.stringify({ email, role: 'super_admin' }));
    return { id, created: true };
  });
}

const fail = (msg) => {
  console.error(msg);
  process.exitCode = 1;
};

async function main() {
  let args;
  try {
    ({ values: args } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, phone: { type: 'string' }, help: { type: 'boolean', short: 'h' } } }));
  } catch (err) {
    return fail(`${err.message}\n${USAGE}`);
  }
  if (args.help) return console.log(USAGE);

  const parsed = z.object({ email: emailSchema, name: nameSchema, phone: phoneSchema.optional() }).safeParse(args);
  if (!parsed.success) {
    return fail(`${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('\n')}\n${USAGE}`);
  }

  let password = process.env.ADMIN_PASSWORD;
  if (!password) {
    if (!process.stdin.isTTY) return fail('Set ADMIN_PASSWORD or run this command in an interactive terminal (hidden prompt).');
    try {
      password = await promptHidden('New super admin password: ');
      const again = await promptHidden('Repeat password: ');
      if (password !== again) return fail('Passwords do not match.');
    } catch (err) {
      return fail(err.message);
    }
  }
  const pw = passwordSchema.safeParse(password);
  if (!pw.success) return fail(`Password rejected: ${pw.error.issues.map((i) => i.message).join('; ')}`);
  if (password === DEMO_PASSWORD) return fail('Password rejected: the demo password cannot be used.');

  migrate();
  const r = upsertSuperAdmin({ ...parsed.data, password });
  console.log(r.created
    ? `Super admin created: ${parsed.data.email} (id ${r.id}). Sign in at /portal/login.html.`
    : `Existing account ${parsed.data.email} (id ${r.id}) is now an active super admin with the new password; its old sessions were ended.`);
  return undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().finally(() => { try { db.close(); } catch { /* ignore */ } });
}
