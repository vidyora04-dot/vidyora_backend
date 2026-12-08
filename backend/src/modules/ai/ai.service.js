// AI study assistant: settings, status, quota, conversations, usage. The Claude call itself lives in ai.claude.js.
import { db, transaction } from '../../db/connection.js';
import { config } from '../../config/env.js';
import { ApiError } from '../../utils/ApiError.js';
import { pageMeta } from '../../utils/pagination.js';
import { inList, isTeacherScoped, studentBatchIds, studentCourseIds, teacherCourseIds } from '../../utils/scope.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { nowIso } from '../../utils/sql.js';
import { V3_SETTINGS_DEFAULTS } from '../../db/migrate-v3.js';
import { learnerContext, STABLE_SYSTEM_PROMPT } from './ai.prompt.js';

export const HISTORY_LIMIT = 20;
const DEFAULT_TITLE = 'New conversation';

const today = () => new Date().toISOString().slice(0, 10); // usage day = UTC date

// ---------- settings ----------
const setting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? V3_SETTINGS_DEFAULTS[k];
const intSetting = (k) => {
  const n = Number.parseInt(setting(k), 10);
  return Number.isFinite(n) && n >= 0 ? n : Number(V3_SETTINGS_DEFAULTS[k]);
};

export function getSettings() {
  return {
    ai_enabled: setting('ai_enabled') !== '0',
    ai_daily_limit_student: intSetting('ai_daily_limit_student'),
    ai_daily_limit_staff: intSetting('ai_daily_limit_staff'),
    key_configured: !!config.ai.apiKey,
    model: config.ai.model,
    effort: config.ai.effort,
  };
}

export function updateSettings(d) {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const changed = [];
  transaction(() => {
    if (d.ai_enabled !== undefined) { up.run('ai_enabled', d.ai_enabled ? '1' : '0'); changed.push('ai_enabled'); }
    for (const k of ['ai_daily_limit_student', 'ai_daily_limit_staff']) {
      if (d[k] !== undefined) { up.run(k, String(d[k])); changed.push(k); }
    }
  });
  return { settings: getSettings(), changed };
}

/** Enabled when an API key is configured AND the admin switch is on. */
export function availability() {
  if (!config.ai.apiKey) return { enabled: false, reason: 'not_configured' };
  if (setting('ai_enabled') === '0') return { enabled: false, reason: 'disabled_by_admin' };
  return { enabled: true };
}

export function assertEnabled() {
  const a = availability();
  if (a.enabled) return;
  throw new ApiError('AI_DISABLED', a.reason === 'not_configured'
    ? 'The AI study assistant is not set up yet. Please ask the administrator to add an API key.'
    : 'The AI study assistant is turned off by the administrator.');
}

/** Daily request limit for this user (0 = no AI requests for that group). */
export const dailyLimitFor = (user) => intSetting(user.role === 'student' ? 'ai_daily_limit_student' : 'ai_daily_limit_staff');

export const usedToday = (userId) => db.prepare('SELECT requests FROM ai_usage WHERE user_id = ? AND day = ?').get(userId, today())?.requests ?? 0;

export function status(user) {
  const a = availability();
  const limit = dailyLimitFor(user);
  const used = usedToday(user.id);
  const out = { enabled: a.enabled, daily_limit: limit, used_today: used, remaining_today: Math.max(0, limit - used) };
  if (!a.enabled) out.reason = a.reason;
  if (hasPermission(user, 'ai.manage')) out.model = config.ai.model;
  return out;
}

/** Atomically reserves one request from today's quota; 429 when exhausted. */
export function reserveRequest(user) {
  const limit = dailyLimitFor(user);
  return transaction(() => {
    const used = usedToday(user.id);
    if (used >= limit) {
      throw new ApiError('RATE_LIMITED', `You have used all ${limit} AI questions for today. The limit resets at midnight UTC — or ask your teacher.`);
    }
    db.prepare(`INSERT INTO ai_usage (user_id, day, requests) VALUES (?, ?, 1)
                ON CONFLICT(user_id, day) DO UPDATE SET requests = requests + 1`).run(user.id, today());
    return used + 1;
  });
}

/** Gives a reserved request back (the API call failed, so it should not count). */
export function refundRequest(userId) {
  db.prepare('UPDATE ai_usage SET requests = MAX(0, requests - 1) WHERE user_id = ? AND day = ?').run(userId, today());
}

export function recordTokens(userId, input, output) {
  db.prepare(`INSERT INTO ai_usage (user_id, day, requests, input_tokens, output_tokens) VALUES (?, ?, 0, ?, ?)
              ON CONFLICT(user_id, day) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens,
                                                      output_tokens = output_tokens + excluded.output_tokens`)
    .run(userId, today(), input, output);
}

// ---------- conversations ----------
const CONV_SELECT = `
  SELECT cv.id, cv.user_id, cv.course_id, cv.subject_id, cv.title, cv.created_at, cv.updated_at,
         c.title AS course_title, s.name AS subject_name,
         (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = cv.id) AS message_count
  FROM ai_conversations cv
  LEFT JOIN courses c ON c.id = cv.course_id
  LEFT JOIN subjects s ON s.id = cv.subject_id`;

const shapeConv = ({ user_id, ...c }) => c;
const shapeMessage = (m) => ({ ...m, ai_generated: m.role === 'assistant' });

/** Own conversation or 404 (other users' conversations are indistinguishable from missing ones). */
export function ownConversation(user, id) {
  const c = db.prepare(`${CONV_SELECT} WHERE cv.id = ? AND cv.user_id = ?`).get(id, user.id);
  if (!c) throw ApiError.notFound('Conversation');
  return c;
}

export function listConversations(user, { limit, offset, page }) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM ai_conversations WHERE user_id = ?').get(user.id).n;
  const rows = db.prepare(`${CONV_SELECT} WHERE cv.user_id = ? ORDER BY cv.updated_at DESC, cv.id DESC LIMIT ? OFFSET ?`).all(user.id, limit, offset);
  return { rows: rows.map(shapeConv), meta: pageMeta({ page, limit }, total) };
}

/** Courses this user may pick: students → enrolled; teachers → courses they teach; other staff → any. */
function assertCoursePick(user, courseId, subjectId) {
  if (courseId == null) {
    if (subjectId != null) throw ApiError.validation('Pick a course for this subject', [{ field: 'subject_id', message: 'course_id is required with subject_id' }]);
    return;
  }
  if (!db.prepare('SELECT 1 FROM courses WHERE id = ?').get(courseId)) throw ApiError.validation('Course does not exist', [{ field: 'course_id', message: 'Unknown course' }]);
  if (user.role === 'student' && !studentCourseIds(user.id).includes(courseId)) throw ApiError.forbidden('You can only pick courses you are enrolled in');
  if (isTeacherScoped(user) && !teacherCourseIds(user.id).includes(courseId)) throw ApiError.forbidden('You can only pick courses you teach');
  if (subjectId != null) {
    const s = db.prepare('SELECT course_id FROM subjects WHERE id = ?').get(subjectId);
    if (!s || s.course_id !== courseId) throw ApiError.validation('Subject does not belong to this course', [{ field: 'subject_id', message: 'Invalid subject for this course' }]);
  }
}

export function createConversation(user, { course_id, subject_id, title }) {
  assertCoursePick(user, course_id ?? null, subject_id ?? null);
  const res = db.prepare('INSERT INTO ai_conversations (user_id, course_id, subject_id, title) VALUES (?, ?, ?, ?)')
    .run(user.id, course_id ?? null, subject_id ?? null, title || DEFAULT_TITLE);
  return shapeConv(ownConversation(user, Number(res.lastInsertRowid)));
}

export function getConversation(user, id) {
  const c = ownConversation(user, id);
  const messages = db.prepare('SELECT id, role, content, input_tokens, output_tokens, created_at FROM ai_messages WHERE conversation_id = ? ORDER BY id')
    .all(id).map(shapeMessage);
  return { ...shapeConv(c), messages };
}

export function deleteConversation(user, id) {
  ownConversation(user, id);
  db.prepare('DELETE FROM ai_conversations WHERE id = ?').run(id);
  return { id, deleted: true };
}

// ---------- building a request ----------
function openTestsFor(user, courseId) {
  if (user.role !== 'student') return [];
  const courseIds = courseId ? [courseId] : studentCourseIds(user.id);
  const batchIds = studentBatchIds(user.id);
  const now = nowIso();
  return db.prepare(`
    SELECT t.title FROM tests t
    WHERE t.status = 'published' AND t.course_id IN (${inList(courseIds)}) AND (t.batch_id IS NULL OR t.batch_id IN (${inList(batchIds)}))
      AND (t.available_from IS NULL OR t.available_from <= ?) AND (t.available_until IS NULL OR t.available_until >= ?)
      AND NOT EXISTS (SELECT 1 FROM test_attempts a WHERE a.test_id = t.id AND a.student_id = ? AND a.status = 'submitted')
    ORDER BY t.id LIMIT 10`).all(...courseIds, ...batchIds, now, now, user.id).map((r) => r.title);
}

/**
 * Validates and stores the user's message, reserves quota and returns everything the Claude call needs.
 * Throws ApiError (503 / 404 / 403 / 429) BEFORE any streaming starts.
 */
export function prepareTurn(user, conversationId, content) {
  assertEnabled();
  const conv = ownConversation(user, conversationId);
  if (conv.course_id != null && user.role === 'student' && !studentCourseIds(user.id).includes(conv.course_id)) {
    throw ApiError.forbidden('You are no longer enrolled in this conversation\'s course');
  }
  reserveRequest(user);
  const msgId = transaction(() => {
    const res = db.prepare("INSERT INTO ai_messages (conversation_id, role, content) VALUES (?, 'user', ?)").run(conv.id, content);
    const title = conv.title === DEFAULT_TITLE ? content.replace(/\s+/g, ' ').trim().slice(0, 60) : conv.title;
    db.prepare('UPDATE ai_conversations SET title = ?, updated_at = ? WHERE id = ?').run(title, nowIso(), conv.id);
    return Number(res.lastInsertRowid);
  });

  const history = db.prepare('SELECT role, content FROM (SELECT id, role, content FROM ai_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id')
    .all(conv.id, HISTORY_LIMIT).map((m) => ({ role: m.role, content: m.content }));
  while (history.length && history[0].role !== 'user') history.shift(); // the API needs a user turn first

  const course = conv.course_id ? db.prepare(`SELECT c.title, c.level, cat.name AS category FROM courses c
                                              JOIN categories cat ON cat.id = c.category_id WHERE c.id = ?`).get(conv.course_id) : null;
  const classLevel = user.role === 'student' ? db.prepare('SELECT class_level FROM student_profiles WHERE user_id = ?').get(user.id)?.class_level : null;
  const system = [
    // Stable, cacheable prefix first …
    { type: 'text', text: STABLE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
    // … per-learner context after the breakpoint (no names / emails / phone numbers are sent).
    { type: 'text', text: learnerContext({ role: user.role, classLevel, course, subject: conv.subject_name, openTests: openTestsFor(user, conv.course_id), today: today() }) },
  ];
  // Multi-turn caching: breakpoint on the newest user turn so the next request re-reads the prior conversation.
  const last = history[history.length - 1];
  history[history.length - 1] = { role: 'user', content: [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }] };
  return { conversation: conv, userMessageId: msgId, system, messages: history };
}

export function saveAssistantMessage(user, conversationId, content, inputTokens, outputTokens) {
  const id = transaction(() => {
    const res = db.prepare("INSERT INTO ai_messages (conversation_id, role, content, input_tokens, output_tokens) VALUES (?, 'assistant', ?, ?, ?)")
      .run(conversationId, content, inputTokens, outputTokens);
    db.prepare('UPDATE ai_conversations SET updated_at = ? WHERE id = ?').run(nowIso(), conversationId);
    recordTokens(user.id, inputTokens, outputTokens);
    return Number(res.lastInsertRowid);
  });
  return id;
}

// ---------- escalate to a teacher doubt ----------
export function escalationDraft(user, conversationId, messageId) {
  const conv = ownConversation(user, conversationId);
  if (user.role !== 'student') throw ApiError.forbidden('Only students can send a question to their teacher');
  if (conv.course_id == null) throw ApiError.validation('Pick a course for this conversation before asking a teacher', [{ field: 'course_id', message: 'Conversation has no course' }]);
  const answer = messageId
    ? db.prepare("SELECT id, content FROM ai_messages WHERE id = ? AND conversation_id = ? AND role = 'assistant'").get(messageId, conv.id)
    : db.prepare("SELECT id, content FROM ai_messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1").get(conv.id);
  if (messageId && !answer) throw ApiError.notFound('Message');
  const question = db.prepare("SELECT content FROM ai_messages WHERE conversation_id = ? AND role = 'user' AND id < ? ORDER BY id DESC LIMIT 1")
    .get(conv.id, answer ? answer.id : Number.MAX_SAFE_INTEGER);
  if (!question) throw ApiError.validation('Ask the assistant a question first');
  const q = question.content.trim();
  const excerpt = answer ? answer.content.replace(/\s+/g, ' ').trim() : '';
  const suffix = excerpt ? `\n\n— AI assistant's answer (excerpt, AI-generated): ${excerpt}` : '';
  let text = `${q.slice(0, 1400)}${suffix}`;
  if (text.length > 1990) text = `${text.slice(0, 1987)}...`;
  return { course_id: conv.course_id, subject_id: conv.subject_id ?? null, question: text };
}

// ---------- admin usage ----------
export function usage(days) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const byDay = new Map(db.prepare(`SELECT day, SUM(requests) AS requests, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
                                    FROM ai_usage WHERE day >= ? GROUP BY day`).all(since).map((r) => [r.day, r]));
  const per_day = [];
  for (let t = Date.parse(`${since}T00:00:00Z`); t <= Date.now(); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    const r = byDay.get(d);
    per_day.push({ day: d, requests: r?.requests ?? 0, input_tokens: r?.input_tokens ?? 0, output_tokens: r?.output_tokens ?? 0 });
  }
  const top_users = db.prepare(`
    SELECT u.id AS user_id, u.name, r.key AS role, SUM(a.requests) AS requests, SUM(a.input_tokens) AS input_tokens, SUM(a.output_tokens) AS output_tokens
    FROM ai_usage a JOIN users u ON u.id = a.user_id JOIN roles r ON r.id = u.role_id
    WHERE a.day >= ? GROUP BY a.user_id ORDER BY requests DESC, input_tokens DESC LIMIT 10`).all(since).map((r) => ({ ...r }));
  const totals = per_day.reduce((t, d) => ({
    requests: t.requests + d.requests, input_tokens: t.input_tokens + d.input_tokens, output_tokens: t.output_tokens + d.output_tokens,
  }), { requests: 0, input_tokens: 0, output_tokens: 0 });
  return { days, from: since, per_day, top_users, totals, conversations: db.prepare('SELECT COUNT(*) AS n FROM ai_conversations').get().n };
}
