// iCalendar (.ics, RFC 5545) export of classes: students (own batches) and staff (teachers: own batches).
import { db } from '../../db/connection.js';
import { inList, isTeacherScoped, studentBatchIds } from '../../utils/scope.js';

const PAST_DAYS = 30;
const FUTURE_DAYS = 120;

/** Escape TEXT values (RFC 5545 §3.3.11). */
// A bare CR (or other line terminator) must be escaped too, or a title could inject new iCalendar properties.
export const icsEscape = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,')
  .replace(/\r\n|[\r\n\u2028\u2029]/g, '\\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');

/** Fold content lines longer than 75 octets (continuation lines start with one space). */
export function foldLine(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let cur = '';
  let curLen = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8');
    const limit = parts.length === 0 ? 75 : 74;
    if (curLen + n > limit) { parts.push(cur); cur = ''; curLen = 0; }
    cur += ch; curLen += n;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

const icsDate = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

function buildIcs(name, classes, { portalLink, withMeetingLink, host }) {
  const now = icsDate(new Date().toISOString());
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//VIDYORA//Classes//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsEscape(name)}`, 'X-WR-TIMEZONE:Asia/Kolkata',
  ];
  for (const c of classes) {
    const start = Date.parse(c.starts_at);
    const end = new Date(start + c.duration_min * 60_000).toISOString();
    const desc = [
      `${c.course_title} · ${c.batch_name}`,
      c.subject_name ? `Subject: ${c.subject_name}` : null,
      c.teacher_name ? `Teacher: ${c.teacher_name}` : null,
      withMeetingLink && c.meeting_url && c.status !== 'cancelled' ? `Join: ${c.meeting_url}` : `Join from the VIDYORA portal: ${portalLink}`,
    ].filter(Boolean).join('\n');
    lines.push(
      'BEGIN:VEVENT',
      `UID:class-${c.id}@${host}`,
      `DTSTAMP:${now}`,
      `DTSTART:${icsDate(c.starts_at)}`,
      `DTEND:${icsDate(end)}`,
      `SUMMARY:${icsEscape(c.status === 'cancelled' ? `[Cancelled] ${c.title}` : c.title)}`,
      `DESCRIPTION:${icsEscape(desc)}`,
      `URL:${portalLink}`,
      `STATUS:${c.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'}`,
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

const SELECT = `
  SELECT lc.id, lc.title, lc.starts_at, lc.duration_min, lc.meeting_url, lc.status, b.name AS batch_name, b.teacher_id,
         c.title AS course_title, s.name AS subject_name, t.name AS teacher_name
  FROM live_classes lc JOIN batches b ON b.id = lc.batch_id JOIN courses c ON c.id = b.course_id
  LEFT JOIN subjects s ON s.id = lc.subject_id LEFT JOIN users t ON t.id = b.teacher_id`;

const windowParams = () => [new Date(Date.now() - PAST_DAYS * 86_400_000).toISOString(), new Date(Date.now() + FUTURE_DAYS * 86_400_000).toISOString()];

/** Student: classes of their active batches. No meeting links (review MED 3): students join via the portal. */
export function studentIcs(studentId, origin) {
  const ids = studentBatchIds(studentId);
  const rows = db.prepare(`${SELECT} WHERE lc.batch_id IN (${inList(ids)}) AND lc.starts_at BETWEEN ? AND ? ORDER BY lc.starts_at`)
    .all(...ids, ...windowParams());
  return buildIcs('VIDYORA classes', rows, { portalLink: `${origin}/portal/student/timetable.html`, withMeetingLink: false, host: new URL(origin).host });
}

/** Staff: teachers get their own batches (with links); other staff get all classes without meeting links. */
export function staffIcs(user, origin) {
  const teacher = isTeacherScoped(user);
  const rows = teacher
    ? db.prepare(`${SELECT} WHERE b.teacher_id = ? AND lc.starts_at BETWEEN ? AND ? ORDER BY lc.starts_at`).all(user.id, ...windowParams())
    : db.prepare(`${SELECT} WHERE lc.starts_at BETWEEN ? AND ? ORDER BY lc.starts_at`).all(...windowParams());
  const page = teacher ? 'teacher/classes.html' : 'admin/classes.html';
  return buildIcs('VIDYORA classes', rows, { portalLink: `${origin}/portal/${page}`, withMeetingLink: teacher, host: new URL(origin).host });
}
