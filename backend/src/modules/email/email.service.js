// v5 §28.1: outbox API + the platform's transactional mails. Every helper here is best-effort: it never throws,
// so a mail problem can never break registration, password reset, enquiries, etc.
import { db } from '../../db/connection.js';
import { config } from '../../config/env.js';
import { ApiError } from '../../utils/ApiError.js';
import { pageMeta } from '../../utils/pagination.js';
import { sendMail, mailStatus } from '../../utils/mailer.js';
import * as tpl from '../../utils/mailTemplates.js';

// ---------- links ----------
/**
 * Origin used for links in mails. PUBLIC_ORIGIN wins. Outside production the request origin is used.
 * Production never trusts the Host header (a forged Host would send reset links to an attacker's domain):
 * without PUBLIC_ORIGIN it falls back to the first ALLOWED_ORIGINS entry, else null (no link).
 */
export function mailOrigin(req) {
  if (config.publicOrigin) return config.publicOrigin;
  if (config.isProd) return config.allowedOrigins[0] || null;
  return req ? `${req.protocol}://${req.get('host')}` : null;
}

const portalUrl = (req, page) => {
  const o = mailOrigin(req);
  return o ? `${o}/portal/${page}` : null;
};

function safely(label, fn) {
  try {
    return fn();
  } catch (err) {
    console.error(`[mail] ${label} failed:`, err.message);
    return null;
  }
}

// ---------- transactional mails ----------
export function sendPasswordResetMail(req, userId, token) {
  return safely('password_reset', () => {
    const u = db.prepare('SELECT name, email FROM users WHERE id = ?').get(userId);
    if (!u) return null;
    const origin = mailOrigin(req);
    const subject = 'Reset your VIDYORA password';
    if (!origin) {
      // Recorded so a super admin sees why no mail arrived; nothing is sent.
      const r = db.prepare(`INSERT INTO email_outbox (to_email, subject, kind, status, error)
                            VALUES (?, ?, 'password_reset', 'failed', ?)`)
        .run(u.email, subject, 'PUBLIC_ORIGIN is not configured: cannot build a trusted reset link');
      console.error('[mail] password_reset not sent: set PUBLIC_ORIGIN in backend/.env');
      return { id: Number(r.lastInsertRowid), status: 'failed' };
    }
    const url = `${origin}/portal/reset-password.html?token=${encodeURIComponent(token)}`;
    return sendMail({ to: u.email, kind: 'password_reset', sensitive: true, ...tpl.passwordResetMail({ name: u.name, url }) });
  });
}

/** Account created by an admin (users / enquiry convert) or by self-registration. Never contains a password. */
export function sendWelcomeMail(req, user, { selfRegistered = false } = {}) {
  return safely('welcome', () => sendMail({
    to: user.email, kind: 'welcome',
    ...tpl.welcomeMail({ name: user.name, email: user.email, role: user.role, loginUrl: portalUrl(req, 'login.html'), selfRegistered }),
  }));
}

/** To the `contact_email` site setting, if set. */
export function sendEnquiryMail(req, enquiry) {
  return safely('enquiry_received', () => {
    const to = db.prepare("SELECT value FROM settings WHERE key = 'contact_email'").get()?.value?.trim();
    if (!to) return null;
    return sendMail({ to, kind: 'enquiry_received', ...tpl.enquiryReceivedMail({ enquiry, portalUrl: portalUrl(req, 'admin/enquiries.html') }) });
  });
}

export function sendPasswordChangedMail(req, userId, { byAdmin = false } = {}) {
  return safely('password_changed', () => {
    const u = db.prepare("SELECT name, email, status FROM users WHERE id = ?").get(userId);
    if (!u) return null;
    return sendMail({
      to: u.email, kind: 'password_changed',
      ...tpl.passwordChangedMail({ name: u.name, when: Date.now(), byAdmin, resetUrl: portalUrl(req, 'forgot-password.html') }),
    });
  });
}

// ---------- API ----------
export const status = () => mailStatus();

const LIST_COLS = 'id, to_email, subject, kind, status, error, created_at, sent_at';

export function list({ kind, status: st }, { page, limit, offset }) {
  const where = [];
  const params = [];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (st) { where.push('status = ?'); params.push(st); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM email_outbox ${w}`).get(...params).n;
  const rows = db.prepare(`SELECT ${LIST_COLS} FROM email_outbox ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map((r) => ({ ...r })), meta: pageMeta({ page, limit }, total) };
}

export function get(id) {
  const r = db.prepare(`SELECT ${LIST_COLS}, body_text, body_html FROM email_outbox WHERE id = ?`).get(id);
  if (!r) throw ApiError.notFound('Email');
  const redacted = config.isProd && r.kind === 'password_reset';
  return { ...r, body_text: redacted ? null : r.body_text, body_html: redacted ? null : r.body_html, redacted };
}

export function sendTest(actor, to) {
  const r = sendMail({ to, kind: 'test', ...tpl.testMail({ sentBy: actor.name }) });
  if (!r) throw new ApiError('INTERNAL_ERROR', 'Could not record the test email');
  return { id: r.id, status: r.status, mode: mailStatus().mode };
}
