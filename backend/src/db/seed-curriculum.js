// §39 dev/demo seed (never in production without SEED_DEMO=1 — called only from the demo branch of seed()):
// a sample curriculum for the NEET Complete course covering every lesson type, plus a little student progress.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, transaction } from './connection.js';
import { config } from '../config/env.js';

const one = (sql, ...p) => db.prepare(sql).get(...p);

/** A tiny valid one-page PDF (generated, no binary fixture needed). */
function samplePdf(lines) {
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 16 : 11} Tf 56 ${770 - i * 22} Td (${l.replace(/[()\\]/g, '')}) Tj ET`).join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const WELCOME = `## Welcome to NEET Complete

This course follows the **NCERT-first** approach used in every live class. Each module is one chapter:

1. Watch the class recording (or join the live class).
2. Read the notes and solve the practice sheet.
3. Take the chapter test and submit the assignment.

> Tip: lessons tick themselves off when you finish a video (90 % watched) or submit a test/assignment. You can also press **Mark as complete**.

Questions? Use *Doubts* in the portal — your teacher answers within a day.`;

const KEY_POINTS = `### Breathing & Exchange of Gases — key points

- Exchange of gases happens by **simple diffusion** across the alveolar membrane.
- pO2 alveoli ≈ 104 mm Hg, pCO2 alveoli ≈ 40 mm Hg.
- About **97 %** of O2 is carried by haemoglobin as oxyhaemoglobin.
- The O2–Hb dissociation curve is *sigmoid*; high pCO2, H+ and temperature shift it to the right (Bohr effect).

---

Revise NCERT Class 11, Chapter 14 (Breathing and Exchange of Gases).`;

export function seedCurriculum() {
  const course = one("SELECT id FROM courses WHERE slug = 'neet-complete'");
  if (!course || one('SELECT 1 FROM course_modules WHERE course_id = ?', course.id)) return;
  const teacher = one("SELECT id FROM users WHERE email = 'teacher@vidyora.local'")?.id ?? null;
  const student = one("SELECT id FROM users WHERE email = 'student@vidyora.local'")?.id ?? null;
  const subject = (name) => one('SELECT id FROM subjects WHERE course_id = ? AND name = ?', course.id, name)?.id ?? null;
  const ref = (sql, title) => one(sql, course.id, title)?.id ?? null;

  // A real (generated) PDF for the public free-preview notes lesson.
  // Stored under uploads/samples (not materials/) so material-upload accounting in tests stays exact.
  const rel = `samples/${crypto.randomUUID()}.pdf`;
  fs.mkdirSync(path.join(config.uploadsDir, 'samples'), { recursive: true, mode: 0o700 });
  const pdf = samplePdf(['Breathing & Exchange of Gases - NCERT summary', 'VIDYORA - NEET Complete (free sample)',
    '1. Respiratory organs and the human respiratory system', '2. Mechanism of breathing: inspiration and expiration',
    '3. Exchange of gases in alveoli and tissues', '4. Transport of O2 and CO2', '5. Regulation of respiration']);
  fs.writeFileSync(path.join(config.uploadsDir, rel), pdf, { mode: 0o600 });

  transaction(() => {
    const t = new Date().toISOString();
    db.prepare(`UPDATE courses SET overview = ?, outcomes = ?, requirements = ?, language = ?, fee_text = ?, status = 'published',
        published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?`).run(
      'A complete NEET-UG programme taught live in batches of six. Every chapter has a class recording, notes, practice sheets, a chapter test and an assignment, so you always know what to study next.',
      JSON.stringify(['Master NCERT Biology line by line', 'Solve NEET-level Physics numericals with confidence', 'Build exam temperament with weekly NTA-pattern tests', 'Track your chapter-wise progress']),
      JSON.stringify(['Studying in Class 11 or 12 (PCB)', 'A laptop, tablet or phone with internet for live classes']),
      'English & Hindi', 'Fee shared after your free demo class · instalments available', t, t, course.id);

    const matId = Number(db.prepare(`INSERT INTO materials (course_id, subject_id, title, type, url, description, created_by, file_path, file_name, file_size, mime_type, is_downloadable)
      VALUES (?, ?, ?, 'pdf', '#', ?, ?, ?, ?, ?, 'application/pdf', 1)`)
      .run(course.id, subject('Zoology'), 'Breathing & Exchange of Gases – NCERT Summary (sample)', 'One-page chapter summary (free sample).',
        teacher, rel, 'breathing-ncert-summary.pdf', pdf.length).lastInsertRowid);
    db.prepare('UPDATE materials SET url = ? WHERE id = ?').run(`/api/v1/materials/${matId}/file`, matId);

    const addModule = (pos, title, description, subj) => Number(db.prepare(
      'INSERT INTO course_modules (course_id, subject_id, title, description, position) VALUES (?, ?, ?, ?, ?)',
    ).run(course.id, subj, title, description, pos).lastInsertRowid);
    const addLesson = (moduleId, pos, l) => {
      const cols = { module_id: moduleId, course_id: course.id, position: pos, created_by: teacher, status: 'published', is_preview: 0, ...l };
      const keys = Object.keys(cols);
      return Number(db.prepare(`INSERT INTO course_lessons (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => cols[k])).lastInsertRowid);
    };

    const m1 = addModule(1, 'Getting started', 'How the course works and how to study with VIDYORA.', null);
    const welcome = addLesson(m1, 1, { title: 'Welcome & how this course works', type: 'text', body: WELCOME, is_preview: 1, duration_min: 5 });
    // Sample public video id (YouTube's own developer demo video) — replace with your channel's orientation video.
    addLesson(m1, 2, { title: 'Course orientation (sample video)', type: 'video', video_source: 'youtube', youtube_id: 'M7lc1UVf-VE', is_preview: 1, duration_min: 3 });

    const m2 = addModule(2, 'Physics · Laws of Motion', 'Newton’s laws, friction, free-body diagrams and numericals.', subject('Physics'));
    const rec = ref("SELECT id FROM recordings WHERE course_id = ? AND title = ? AND deleted_at IS NULL AND file_path IS NOT NULL", 'Laws of Motion – Problem Practice');
    let recLesson = null;
    let pos = 1;
    if (rec) recLesson = addLesson(m2, pos++, { title: 'Class recording: Laws of Motion – Problem Practice', type: 'video', video_source: 'recording', recording_id: rec, duration_min: 90 });
    const dpp = ref('SELECT id FROM materials WHERE course_id = ? AND title = ?', 'Laws of Motion – DPP 01');
    if (dpp) addLesson(m2, pos++, { title: 'Daily practice problems (DPP 01)', type: 'notes', material_id: dpp, duration_min: 30 });
    const test = ref('SELECT id FROM tests WHERE course_id = ? AND title = ?', 'Laws of Motion – Weekly Test');
    if (test) addLesson(m2, pos++, { title: 'Chapter test: Laws of Motion', type: 'test', test_id: test, duration_min: 25 });
    const asg = ref('SELECT id FROM assignments WHERE course_id = ? AND title = ?', 'Laws of Motion – Numericals Worksheet');
    if (asg) addLesson(m2, pos++, { title: 'Assignment: Numericals worksheet', type: 'assignment', assignment_id: asg, duration_min: 45 });

    const m3 = addModule(3, 'Zoology · Breathing & Exchange of Gases', 'NCERT Class 11, Chapter 14.', subject('Zoology'));
    addLesson(m3, 1, { title: 'NCERT summary (free PDF)', type: 'notes', material_id: matId, public_file: 1, is_preview: 1, duration_min: 10 });
    const cls = ref('SELECT lc.id FROM live_classes lc JOIN batches b ON b.id = lc.batch_id WHERE b.course_id = ? AND lc.title = ?', 'Human Physiology: Breathing & Exchange of Gases');
    if (cls) addLesson(m3, 2, { title: 'Live class: Breathing & Exchange of Gases', type: 'live_class', class_id: cls, duration_min: 90 });
    addLesson(m3, 3, { title: 'Key points to remember', type: 'text', body: KEY_POINTS, duration_min: 10 });
    addLesson(m3, 4, { title: 'Practice quiz (coming soon)', type: 'text', status: 'draft', body: 'Draft — not visible to students yet.', duration_min: 15 });

    if (student) {
      const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
      db.prepare(`INSERT INTO lesson_progress (lesson_id, student_id, status, percent, completed_at, last_viewed_at, created_at)
        VALUES (?, ?, 'completed', 100, ?, ?, ?)`).run(welcome, student, ago(30), ago(30), ago(30));
      if (recLesson) {
        db.prepare(`INSERT INTO lesson_progress (lesson_id, student_id, status, watched_seconds, position_seconds, percent, last_viewed_at, created_at)
          VALUES (?, ?, 'in_progress', 0, 0, 0, ?, ?)`).run(recLesson, student, ago(20), ago(20));
      }
    }
  });
}
