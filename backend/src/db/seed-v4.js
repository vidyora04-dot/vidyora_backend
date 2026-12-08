// v4 demo data (fresh DB only, called from seed()): recordings (two real WebM files copied from
// src/db/fixtures/sample-lesson.webm — a 4-second clip recorded with Chrome's MediaRecorder — plus external links),
// a view, a recording_ready notification and some live-class chat for a completed class.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, transaction } from './connection.js';
import { config } from '../config/env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(__dirname, 'fixtures', 'sample-lesson.webm');

const classByTitle = (title) => db.prepare(`
  SELECT lc.id, lc.batch_id, lc.subject_id, lc.title, lc.starts_at, lc.duration_min, lc.recording_url, b.course_id, b.teacher_id
  FROM live_classes lc JOIN batches b ON b.id = lc.batch_id WHERE lc.title = ?`).get(title);
const userId = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email)?.id ?? null;

function copySample() {
  if (!fs.existsSync(SAMPLE)) return null;
  const dir = path.join(config.uploadsDir, 'recordings');
  fs.mkdirSync(dir, { recursive: true });
  const rel = `recordings/${crypto.randomUUID()}.webm`;
  fs.copyFileSync(SAMPLE, path.join(config.uploadsDir, rel));
  return { rel, size: fs.statSync(SAMPLE).size };
}

export function seedV4() {
  const teacher = userId('teacher@vidyora.local');
  const sneha = userId('sneha.iyer@vidyora.local');
  const student = userId('student@vidyora.local');
  const ins = db.prepare(`INSERT INTO recordings (class_id, batch_id, course_id, subject_id, title, description, source, status, file_path, file_name,
      mime, size_bytes, duration_sec, external_url, visibility, consent_confirmed, chunk_count, created_by, recorded_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`);
  const playerUrl = (id) => `/portal/recording.html?id=${id}`;

  transaction(() => {
    const plans = [
      ['Laws of Motion – Problem Practice', 'live_capture', 'Recorded live in VIDYORA Live (demo clip).', teacher],
      ['The Living World – Taxonomy', 'upload', 'Uploaded class video (demo clip).', teacher],
    ];
    for (const [title, source, description, by] of plans) {
      const c = classByTitle(title);
      if (!c) continue;
      const file = copySample();
      if (!file) continue; // never insert a recording that points at a missing file
      const end = new Date(Date.parse(c.starts_at) + c.duration_min * 60_000).toISOString();
      const id = Number(ins.run(c.id, c.batch_id, c.course_id, c.subject_id, title, description, source, file.rel,
        `${title.replace(/[^\w\- ]+/g, '').trim()}.webm`, 'video/webm', file.size, 4, null, 'enrolled', source === 'live_capture' ? 3 : 0,
        by, c.starts_at, end, end).lastInsertRowid);
      db.prepare('UPDATE live_classes SET recording_url = ? WHERE id = ?').run(playerUrl(id), c.id);
      if (student && c.title.startsWith('Laws of Motion')) {
        db.prepare('INSERT INTO recording_views (recording_id, user_id, viewed_at) VALUES (?, ?, ?)').run(id, student, new Date(Date.parse(end) + 3_600_000).toISOString());
        db.prepare('INSERT INTO notifications (user_id, type, title, body, link, is_read, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
          .run(student, 'recording_ready', `Recording available: ${title}`, 'NEET Complete · Physics', playerUrl(id), end);
      }
    }

    // External links (the class's existing lecture link) — no file stored.
    for (const [title, by] of [['Human Physiology: Breathing & Exchange of Gases', teacher], ['Quadratic Equations – Advanced Problems', sneha]]) {
      const c = classByTitle(title);
      if (!c || !/^https:\/\//.test(c.recording_url || '')) continue;
      const end = new Date(Date.parse(c.starts_at) + c.duration_min * 60_000).toISOString();
      ins.run(c.id, c.batch_id, c.course_id, c.subject_id, `${title} – lecture links`, 'Curated lecture videos on this topic (external link).',
        'external', null, null, null, 0, null, c.recording_url, 'enrolled', 0, by, c.starts_at, end, end);
    }

    // Live chat + participation for the completed physics class.
    const c = classByTitle('Laws of Motion – Problem Practice');
    if (c && teacher && student) {
      const at = (min) => new Date(Date.parse(c.starts_at) + min * 60_000).toISOString();
      const chat = db.prepare('INSERT INTO class_chat_messages (class_id, user_id, text, created_at) VALUES (?, ?, ?, ?)');
      chat.run(c.id, teacher, 'Good evening everyone! We start with free-body diagrams.', at(1));
      chat.run(c.id, student, 'Sir, should friction always be drawn opposite to motion?', at(23));
      chat.run(c.id, teacher, 'Opposite to the relative motion (or its tendency) at the contact surface. Good question!', at(24));
      const part = db.prepare('INSERT INTO class_participation (class_id, user_id, joined_at, left_at, seconds) VALUES (?, ?, ?, ?, ?)');
      part.run(c.id, teacher, at(-5), at(90), 95 * 60);
      part.run(c.id, student, at(-2), at(90), 92 * 60);
    }
  });
}
