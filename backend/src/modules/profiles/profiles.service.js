// Teacher profiles, avatars, public teacher list and the personal-data export (§18 + §25.7).
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { removeStored } from '../../utils/uploads.js';
import { avatarUrl, getUserView } from '../auth/auth.service.js';

const parseSubjects = (s) => {
  try { const v = JSON.parse(s ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
};

const EMPTY_PROFILE = { headline: null, bio: null, qualification: null, experience_years: null, subjects: [], is_public: false, sort_order: 0 };

export function teacherProfileOf(userId) {
  const p = db.prepare('SELECT headline, bio, qualification, experience_years, subjects, is_public, sort_order FROM teacher_profiles WHERE user_id = ?').get(userId);
  if (!p) return { ...EMPTY_PROFILE };
  return { ...p, subjects: parseSubjects(p.subjects), is_public: !!p.is_public };
}

const roleOf = (userId) => db.prepare('SELECT r.key AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(userId)?.role;

/** Upsert; `admin` may also set is_public / sort_order. */
export function saveTeacherProfile(userId, data, { admin = false } = {}) {
  const role = roleOf(userId);
  if (!role) throw ApiError.notFound('User');
  if (role !== 'teacher') {
    throw admin ? ApiError.validation('Teacher profiles are only for teacher accounts') : ApiError.forbidden('Only teachers have a teacher profile');
  }
  const keys = ['headline', 'bio', 'qualification', 'experience_years', 'subjects', ...(admin ? ['is_public', 'sort_order'] : [])]
    .filter((k) => data[k] !== undefined);
  transaction(() => {
    db.prepare('INSERT OR IGNORE INTO teacher_profiles (user_id) VALUES (?)').run(userId);
    if (keys.length) {
      const val = (k) => (k === 'subjects' ? JSON.stringify(data.subjects ?? []) : k === 'is_public' ? (data.is_public ? 1 : 0) : data[k]);
      db.prepare(`UPDATE teacher_profiles SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE user_id = ?`).run(...keys.map(val), userId);
    }
  });
  return teacherProfileOf(userId);
}

export function setAvatar(userId, upload) {
  const old = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(userId)?.avatar_path;
  db.prepare('UPDATE users SET avatar_path = ? WHERE id = ?').run(upload.rel, userId);
  if (old && old !== upload.rel) removeStored(old);
  return { avatar_url: avatarUrl(userId, upload.rel) };
}

export function removeAvatar(userId) {
  const old = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(userId)?.avatar_path;
  db.prepare('UPDATE users SET avatar_path = NULL WHERE id = ?').run(userId);
  if (old) removeStored(old);
  return { avatar_url: null };
}

const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

/** Avatar file for GET /avatars/:id — public teachers for everyone; any active user's avatar for signed-in viewers. */
export function avatarFile(userId, viewer) {
  const u = db.prepare(`SELECT u.id, u.avatar_path, u.status, r.key AS role, tp.is_public
                        FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN teacher_profiles tp ON tp.user_id = u.id
                        WHERE u.id = ?`).get(userId);
  if (!u || !u.avatar_path) throw ApiError.notFound('Avatar');
  const publicTeacher = u.role === 'teacher' && u.status === 'active' && u.is_public === 1;
  if (!publicTeacher && !viewer) throw ApiError.notFound('Avatar');
  const ext = u.avatar_path.split('.').pop().toLowerCase();
  return { rel: u.avatar_path, mime: MIME_BY_EXT[ext] || 'application/octet-stream', name: `avatar-${u.id}.${ext}`, publicTeacher };
}

/** 🌐 Public teacher cards: no email, phone or other contact details. */
export function publicTeachers() {
  return db.prepare(`
    SELECT u.id, u.name, u.avatar_path, tp.headline, tp.bio, tp.qualification, tp.experience_years, tp.subjects
    FROM teacher_profiles tp
    JOIN users u ON u.id = tp.user_id
    JOIN roles r ON r.id = u.role_id
    WHERE tp.is_public = 1 AND u.status = 'active' AND r.key = 'teacher' AND u.anonymized_at IS NULL
    ORDER BY tp.sort_order, u.name`).all().map((t) => ({
    id: t.id, name: t.name, headline: t.headline, bio: t.bio, qualification: t.qualification,
    experience_years: t.experience_years, subjects: parseSubjects(t.subjects), avatar_url: avatarUrl(t.id, t.avatar_path),
  }));
}

// ---------- §25.7 personal data export ----------
const rows = (sql, ...p) => db.prepare(sql).all(...p).map((r) => ({ ...r }));

export function exportMyData(userId) {
  const me = getUserView(userId);
  const out = {
    generated_at: new Date().toISOString(),
    notice: 'This file contains the personal data VIDYORA holds about your account. Keep it private.',
    account: me,
    student_profile: me.profile,
    teacher_profile: me.role === 'teacher' ? teacherProfileOf(userId) : null,
    enrollments: rows(`SELECT e.id, e.status, e.enrolled_at, b.name AS batch_name, c.title AS course_title
                       FROM enrollments e JOIN batches b ON b.id = e.batch_id JOIN courses c ON c.id = b.course_id
                       WHERE e.student_id = ? ORDER BY e.enrolled_at`, userId),
    attendance: rows(`SELECT a.class_id, lc.title AS class_title, lc.starts_at, a.status, a.joined_at
                      FROM class_attendance a JOIN live_classes lc ON lc.id = a.class_id WHERE a.student_id = ? ORDER BY lc.starts_at`, userId),
    test_attempts: rows(`SELECT a.test_id, t.title AS test_title, a.status, a.started_at, a.submitted_at, a.answers, a.score, a.max_score,
                                a.correct, a.wrong, a.unanswered
                         FROM test_attempts a JOIN tests t ON t.id = a.test_id WHERE a.student_id = ? ORDER BY a.started_at`, userId)
      .map((r) => ({ ...r, answers: JSON.parse(r.answers || '{}') })),
    assignment_submissions: rows(`SELECT s.id, s.assignment_id, a.title AS assignment_title, s.text_answer, s.file_name, s.submitted_at,
                                         s.is_late, s.status, s.marks, a.max_marks, s.feedback, s.graded_at
                                  FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id
                                  WHERE s.student_id = ? ORDER BY s.submitted_at`, userId),
    // §39 course player progress
    lesson_progress: rows(`SELECT p.lesson_id, l.title AS lesson_title, c.title AS course_title, p.status, p.percent, p.watched_seconds,
                                  p.position_seconds, p.completed_at, p.last_viewed_at
                           FROM lesson_progress p JOIN course_lessons l ON l.id = p.lesson_id JOIN courses c ON c.id = l.course_id
                           WHERE p.student_id = ? ORDER BY p.last_viewed_at`, userId),
    doubts: rows(`SELECT d.id, c.title AS course_title, d.question, d.answer, d.status, d.created_at, d.answered_at,
                         d.attachment_name, d.answer_attachment_name
                  FROM doubts d JOIN courses c ON c.id = d.course_id WHERE d.student_id = ? ORDER BY d.created_at`, userId),
    notifications: rows('SELECT type, title, body, link, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY created_at', userId),
    ai_conversations: rows('SELECT id, title, course_id, subject_id, created_at, updated_at FROM ai_conversations WHERE user_id = ? ORDER BY id', userId)
      .map((c) => ({ ...c, messages: rows('SELECT role, content, created_at FROM ai_messages WHERE conversation_id = ? ORDER BY id', c.id) })),
    ai_usage: rows('SELECT day, requests, input_tokens, output_tokens FROM ai_usage WHERE user_id = ? ORDER BY day', userId),
    activity_log: rows('SELECT action, entity, entity_id, created_at FROM audit_logs WHERE user_id = ? ORDER BY id DESC LIMIT 1000', userId),
  };
  return out;
}
