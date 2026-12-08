// v5 §28.1 mail templates: plain text + simple branded HTML (inline styles only, no remote images/fonts).
// Every user-supplied value is HTML-escaped; links are built by the server, never taken from user input.
const BRAND = 'VIDYORA';
const TAGLINE = 'Learn. Grow. Achieve.';

export const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

/** One line for plain text bodies (no CR/LF injection into the layout). */
const line = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();

const footerText = `\n\n— ${BRAND} · ${TAGLINE}\nThis is an automated message; please do not reply.`;

/**
 * html({title, paragraphs: [escaped html], button?: {label, url}, note?: escaped html})
 */
function layout({ title, paragraphs, button, note }) {
  const p = (h) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1f2937">${h}</p>`;
  const btn = button ? `<p style="margin:22px 0"><a href="${escapeHtml(button.url)}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:600;font-size:15px">${escapeHtml(button.label)}</a></p>
<p style="margin:0 0 14px;font-size:13px;line-height:1.5;color:#6b7280">If the button does not work, copy this link into your browser:<br><span style="word-break:break-all">${escapeHtml(button.url)}</span></p>` : '';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#1e1b4b;padding:20px 28px"><div style="color:#ffffff;font-size:22px;font-weight:700;letter-spacing:2px">${BRAND}</div>
<div style="color:#c7d2fe;font-size:13px;margin-top:2px">${TAGLINE}</div></td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 18px;font-size:20px;color:#111827">${escapeHtml(title)}</h1>
${paragraphs.map(p).join('\n')}
${btn}
${note ? `<p style="margin:18px 0 0;font-size:13px;line-height:1.5;color:#6b7280">${note}</p>` : ''}
</td></tr>
<tr><td style="padding:16px 28px;background:#f9fafb;font-size:12px;color:#9ca3af">${BRAND} · ${TAGLINE}<br>This is an automated message; please do not reply.</td></tr>
</table></td></tr></table></body></html>`;
}

const hello = (name) => (line(name) ? `Hello ${line(name)},` : 'Hello,');

export function passwordResetMail({ name, url, minutes = 30 }) {
  const subject = `Reset your ${BRAND} password`;
  const text = `${hello(name)}\n\nWe received a request to reset the password of your ${BRAND} account.\n`
    + `Open this link within ${minutes} minutes to choose a new password (it works once):\n\n${url}\n\n`
    + `If you did not ask for this, you can ignore this email — your password stays the same.${footerText}`;
  const html = layout({
    title: 'Reset your password',
    paragraphs: [escapeHtml(hello(name)), `We received a request to reset the password of your ${BRAND} account. The link below works once and expires in ${minutes} minutes.`],
    button: { label: 'Choose a new password', url },
    note: 'If you did not ask for this, you can ignore this email — your password stays the same.',
  });
  return { subject, text, html };
}

const ROLE_LABEL = { super_admin: 'Super Admin', admin: 'Admin', teacher: 'Teacher', student: 'Student' };

export function welcomeMail({ name, email, role, loginUrl, selfRegistered = false }) {
  const roleLabel = ROLE_LABEL[role] || 'member';
  const subject = `Welcome to ${BRAND}`;
  const how = selfRegistered
    ? 'Sign in with the email address and password you chose.'
    : 'Your account was created by the VIDYORA team. Sign in with this email address; ask your administrator for your password, or use "Forgot password" on the sign-in page to set your own.';
  const text = `${hello(name)}\n\nWelcome to ${BRAND}! Your ${roleLabel.toLowerCase()} account is ready.\n`
    + `Email: ${line(email)}\n\n${how}\n${loginUrl ? `\nSign in: ${loginUrl}\n` : ''}${footerText}`;
  const html = layout({
    title: `Welcome to ${BRAND}`,
    paragraphs: [
      escapeHtml(hello(name)),
      `Welcome to ${BRAND}! Your ${escapeHtml(roleLabel.toLowerCase())} account is ready.`,
      `Email: <strong>${escapeHtml(email)}</strong>`,
      escapeHtml(how),
    ],
    button: loginUrl ? { label: 'Sign in to the portal', url: loginUrl } : null,
  });
  return { subject, text, html };
}

const ENQUIRY_LABEL = { demo: 'Demo request', contact: 'New enquiry', free_session: 'Free session booking' };

/** Staff notice for a website enquiry — only name, type, course and message (no phone/email of the visitor). */
export function enquiryReceivedMail({ enquiry, portalUrl }) {
  const label = ENQUIRY_LABEL[enquiry.type] || 'New enquiry';
  const subject = `${label}: ${line(enquiry.name).slice(0, 80)}`;
  const rows = [['Name', enquiry.name], ['Type', label], ['Course', enquiry.course_interest || '—'], ['Message', enquiry.message || '—']];
  const text = `${label} received on the ${BRAND} website.\n\n${rows.map(([k, v]) => `${k}: ${k === 'Message' ? String(v) : line(v)}`).join('\n')}\n\n`
    + `Contact details are in the portal${portalUrl ? `: ${portalUrl}` : ' (Admin → Enquiries)'}.${footerText}`;
  const html = layout({
    title: label,
    paragraphs: [
      `A visitor submitted the form on the ${BRAND} website.`,
      rows.map(([k, v]) => `<strong>${k}:</strong> ${escapeHtml(v).replace(/\r?\n/g, '<br>')}`).join('<br>'),
      'Contact details are available in the portal under Admin → Enquiries.',
    ],
    button: portalUrl ? { label: 'Open enquiries', url: portalUrl } : null,
  });
  return { subject, text, html };
}

export function passwordChangedMail({ name, when, resetUrl, byAdmin = false }) {
  const subject = `Your ${BRAND} password was changed`;
  const what = byAdmin ? 'An administrator set a new password for your account' : 'The password of your account was changed';
  const whenText = new Date(when).toUTCString();
  const advice = 'If this was not you, reset your password right away and contact the VIDYORA team.';
  const text = `${hello(name)}\n\n${what} on ${whenText}. All other sessions were signed out.\n\n${advice}\n`
    + `${resetUrl ? `Reset your password: ${resetUrl}\n` : ''}${footerText}`;
  const html = layout({
    title: 'Your password was changed',
    paragraphs: [escapeHtml(hello(name)), `${escapeHtml(what)} on ${escapeHtml(whenText)}. All other sessions were signed out.`, escapeHtml(advice)],
    button: resetUrl ? { label: 'Reset password', url: resetUrl } : null,
  });
  return { subject, text, html };
}

export function testMail({ sentBy }) {
  const subject = `${BRAND} test email`;
  const text = `This is a test email from ${BRAND}, requested by ${line(sentBy)}.\nIf you can read this, email delivery works.${footerText}`;
  const html = layout({
    title: 'Test email',
    paragraphs: [`This is a test email from ${BRAND}, requested by ${escapeHtml(sentBy)}.`, 'If you can read this, email delivery works.'],
  });
  return { subject, text, html };
}
