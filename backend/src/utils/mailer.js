// v5 §28.1 mailer. Transport from env (SMTP_HOST/PORT/SECURE/USER/PASS, MAIL_FROM). Without SMTP_HOST the platform runs
// in "outbox" mode: every mail is recorded in email_outbox (status 'outbox') and never sent.
// Sending is fire-and-forget: sendMail() records the row synchronously, hands the message to nodemailer in the background
// and never throws — a mail problem must never break the request that triggered it.
// Never logged: SMTP_PASS, mail bodies, reset links. Production: bodies of `sensitive` mails (password reset) are not stored.
import nodemailer from 'nodemailer';
import { config } from '../config/env.js';
import { db } from '../db/connection.js';
import { nowIso } from './sql.js';
import { breaker } from './circuitBreaker.js';

// §34: a dead/slow SMTP server fails fast after 5 consecutive failures (circuit open 60 s), hard timeout 60 s per send.
const smtpCircuit = breaker('smtp', { failureThreshold: Number(process.env.SMTP_CIRCUIT_FAILURES) || 5, resetMs: 60_000, timeoutMs: 60_000 });

export const MAIL_KINDS = ['password_reset', 'welcome', 'enquiry_received', 'password_changed', 'test'];

let transport = null;
const pending = new Set();

export const mailMode = () => (config.mail.host ? 'smtp' : 'outbox');

/** GET /email/status — never includes the SMTP user or password. */
export const mailStatus = () => ({ mode: mailMode(), from: config.mail.from, host: config.mail.host || null });

function getTransport() {
  if (!transport) {
    const { host, port, secure, user, pass } = config.mail;
    transport = nodemailer.createTransport({
      host, port, secure,
      auth: user ? { user, pass } : undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      logger: false,
      debug: false,
    });
  }
  return transport;
}

/** Error text safe to store/return: no SMTP password, single line, bounded length. */
function safeError(err) {
  let msg = String(err?.message || err || 'Unknown error').replace(/\s+/g, ' ').trim();
  if (config.mail.pass) msg = msg.split(config.mail.pass).join('***');
  return msg.slice(0, 500) || 'Unknown error';
}

/**
 * sendMail({to, subject, text, html, kind, sensitive}) → {id, status} | null (only when even recording failed).
 * `sensitive` (password reset): the stored body is dropped in production so the outbox never holds a live link.
 */
export function sendMail({ to, subject, text, html = null, kind, sensitive = false }) {
  const mode = mailMode();
  const keepBody = !(sensitive && config.isProd);
  let id;
  try {
    const res = db.prepare(`INSERT INTO email_outbox (to_email, subject, kind, body_text, body_html, status)
                            VALUES (?, ?, ?, ?, ?, ?)`)
      .run(to, subject, kind, keepBody ? text : null, keepBody ? html : null, mode === 'smtp' ? 'queued' : 'outbox');
    id = Number(res.lastInsertRowid);
  } catch (err) {
    console.error('[mail] could not record mail:', err.message);
    return null;
  }
  if (config.isDev) console.log(`[mail] #${id} ${kind} ${mode === 'smtp' ? 'queued' : 'stored in outbox (SMTP not configured)'}`);
  if (mode !== 'smtp') return { id, status: 'outbox' };

  const job = (async () => {
    try {
      await smtpCircuit.call(() => getTransport().sendMail({ from: config.mail.from, to, subject, text, ...(html ? { html } : {}) }));
      db.prepare("UPDATE email_outbox SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?").run(nowIso(), id);
    } catch (err) {
      const msg = safeError(err);
      try { db.prepare("UPDATE email_outbox SET status = 'failed', error = ? WHERE id = ?").run(msg, id); } catch { /* db closed */ }
      if (!config.isTest) console.error(`[mail] #${id} ${kind} failed: ${msg}`);
    }
  })();
  pending.add(job);
  job.finally(() => pending.delete(job));
  return { id, status: 'queued' };
}

/** Resolves when every in-flight send has finished (tests, graceful shutdown). */
export const flushMail = () => Promise.allSettled([...pending]);

/** Scheduler: outbox rows older than 30 days are purged. */
export function purgeOldMail(now = Date.now(), days = 30) {
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  return Number(db.prepare('DELETE FROM email_outbox WHERE created_at < ?').run(cutoff).changes);
}
