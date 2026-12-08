// v3 §18 AI study assistant against a local mock of the Messages API (ANTHROPIC_BASE_URL) — never the real API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { startServer } from './helpers.js';

const FAKE_KEY = 'sk-ant-test-0000000000000000000000000000';
const requests = [];

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_mock' });
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
}

function streamReply(res, model, chunks, stopReason = 'end_turn') {
  sse(res, [
    ['message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 1, cache_creation_input_tokens: 900, cache_read_input_tokens: 0 } } }],
    ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['ping', {}],
    ...chunks.map((text) => ['content_block_delta', { index: 0, delta: { type: 'text_delta', text } }]),
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 42 } }],
    ['message_stop', {}],
  ]);
}

const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    requests.push({ url: req.url, headers: req.headers, body });
    // SDK 1.x sends the key as `Authorization: Bearer`; older versions used x-api-key — accept either.
    if (req.headers['x-api-key'] !== FAKE_KEY && req.headers.authorization !== `Bearer ${FAKE_KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    }
    const last = body.messages.at(-1);
    const text = typeof last.content === 'string' ? last.content : last.content.map((b) => b.text).join('');
    if (text.includes('BADREQ')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'secret upstream detail' } }));
    }
    if (text.includes('REFUSE')) return streamReply(res, body.model, ['Partial text that must not be kept'], 'refusal');
    if (text.includes('LONG')) return streamReply(res, body.model, ['Step 1 ... ', 'Step 2 ...'], 'max_tokens');
    return streamReply(res, body.model, ['Velocity is ', 'the rate of change ', 'of displacement.']);
  });
});

function parseSse(text) {
  return text.split('\n\n').filter((b) => b.startsWith('event:')).map((b) => {
    const [ev, data] = b.split('\n');
    return { event: ev.slice(7), data: JSON.parse(data.slice(6)) };
  });
}

let srv; let student; let student2; let teacher; let superadmin; let config;
before(async () => {
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  process.env.ANTHROPIC_API_KEY = FAKE_KEY;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.AI_FALLBACKS = 'default';
  srv = await startServer();
  ({ config } = await import('../src/config/env.js'));
  [student, student2, teacher, superadmin] = await Promise.all([
    srv.as('student@vidyora.local'), srv.as('ananya.reddy@example.in'), srv.as('teacher@vidyora.local'), srv.as('superadmin@vidyora.local'),
  ]);
});
after(async () => {
  await srv.close();
  mock.close();
});

test('status: enabled with key; no model for non-admins; admin sees model', async () => {
  const s = await student.get('/ai/status');
  assert.equal(s.status, 200);
  assert.equal(s.data.enabled, true);
  assert.equal(s.data.daily_limit, 20);
  assert.ok(!('model' in s.data));
  const a = await superadmin.get('/ai/status');
  assert.equal(a.data.model, 'claude-opus-5-5');
  assert.ok(!JSON.stringify(a.body).includes(FAKE_KEY));
  assert.ok(!JSON.stringify((await superadmin.get('/ai/settings')).body).includes(FAKE_KEY));
});

test('conversation: course pick rules, SSE deltas, request shape, usage recorded, 404 for others', async () => {
  const neet = srv.q.courseId('neet-complete');
  const jee = srv.q.courseId('jee-main-advanced');
  assert.equal((await student.post('/ai/conversations', { course_id: jee })).status, 403, 'not enrolled');
  assert.equal((await teacher.post('/ai/conversations', { course_id: jee })).status, 403, 'not taught');
  const c = await student.post('/ai/conversations', { course_id: neet, subject_id: srv.q.subjectId('neet-complete', 'Physics') });
  assert.equal(c.status, 201);
  const conv = c.data;

  const res = await student.post(`/ai/conversations/${conv.id}/messages`, { content: 'What is velocity?' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const events = parseSse(res.text);
  const deltas = events.filter((e) => e.event === 'delta').map((e) => e.data.text);
  assert.deepEqual(deltas, ['Velocity is ', 'the rate of change ', 'of displacement.']);
  const done = events.find((e) => e.event === 'done');
  assert.equal(done.data.content, 'Velocity is the rate of change of displacement.');
  assert.equal(done.data.stop_reason, 'end_turn');
  assert.equal(done.data.usage.input_tokens, 1020);
  assert.equal(done.data.usage.output_tokens, 42);

  // request shape sent to Claude
  const r = requests.at(-1);
  assert.match(r.url, /^\/v1\/messages/);
  assert.equal(r.body.model, 'claude-opus-5-5');
  assert.equal(r.body.stream, true);
  assert.deepEqual(r.body.thinking, { type: 'adaptive' });
  assert.deepEqual(r.body.output_config, { effort: 'low' });
  assert.equal(r.body.max_tokens, 4000);
  assert.equal(r.body.fallbacks, 'default');
  assert.match(r.headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/);
  assert.deepEqual(r.body.system[0].cache_control, { type: 'ephemeral' });
  assert.match(r.body.system[1].text, /Course: NEET Complete/);
  assert.match(r.body.system[1].text, /Subject: Physics/);
  assert.ok(!JSON.stringify(r.body).includes('student@vidyora.local'), 'no learner email sent');
  assert.ok(!r.body.system[0].text.includes(new Date().toISOString().slice(0, 10)), 'stable prompt has no date');

  // stored + usage
  const full = await student.get(`/ai/conversations/${conv.id}`);
  assert.equal(full.data.messages.length, 2);
  assert.equal(full.data.messages[1].ai_generated, true);
  assert.equal(full.data.title, 'What is velocity?');
  const u = srv.q.one('SELECT requests, input_tokens, output_tokens FROM ai_usage WHERE user_id = ?', srv.q.userId('student@vidyora.local'));
  assert.deepEqual({ ...u }, { requests: 1, input_tokens: 1020, output_tokens: 42 });

  // second turn sends history
  await student.post(`/ai/conversations/${conv.id}/messages`, { content: 'And acceleration?' });
  assert.equal(requests.at(-1).body.messages.length, 3);

  // other users: 404 everywhere
  assert.equal((await student2.get(`/ai/conversations/${conv.id}`)).status, 404);
  assert.equal((await student2.post(`/ai/conversations/${conv.id}/messages`, { content: 'hi' })).status, 404);
  assert.equal((await student2.del(`/ai/conversations/${conv.id}`)).status, 404);
  assert.equal((await student2.get('/ai/conversations')).data.length, 0);

  // escalate → teacher doubt
  const esc = await student.post(`/ai/conversations/${conv.id}/escalate`, {});
  assert.equal(esc.status, 201);
  assert.match(esc.data.question, /And acceleration\?/);
  assert.match(esc.data.question, /AI-generated/);
});

test('refusal → friendly stored message; max_tokens → note appended', async () => {
  const c = (await student.post('/ai/conversations', {})).data;
  const ref = parseSse((await student.post(`/ai/conversations/${c.id}/messages`, { content: 'REFUSE this' })).text);
  const done = ref.find((e) => e.event === 'done');
  assert.equal(done.data.stop_reason, 'refusal');
  assert.match(done.data.content, /can't help with that/);
  const stored = srv.q.one("SELECT content FROM ai_messages WHERE conversation_id = ? AND role = 'assistant'", c.id).content;
  assert.ok(!stored.includes('Partial text'));

  const long = parseSse((await student.post(`/ai/conversations/${c.id}/messages`, { content: 'LONG answer please' })).text);
  const d2 = long.find((e) => e.event === 'done');
  assert.equal(d2.data.stop_reason, 'max_tokens');
  assert.match(d2.data.content, /cut short/);
});

test('upstream errors → SSE error event without upstream text/key; request refunded', async () => {
  const c = (await student.post('/ai/conversations', {})).data;
  const before = srv.q.one('SELECT requests FROM ai_usage WHERE user_id = ?', srv.q.userId('student@vidyora.local')).requests;
  const res = await student.post(`/ai/conversations/${c.id}/messages`, { content: 'BADREQ' });
  const err = parseSse(res.text).find((e) => e.event === 'error');
  assert.equal(err.data.code, 'AI_ERROR');
  assert.ok(!res.text.includes('secret upstream detail'));
  const after = srv.q.one('SELECT requests FROM ai_usage WHERE user_id = ?', srv.q.userId('student@vidyora.local')).requests;
  assert.equal(after, before);

  const saved = config.ai.apiKey;
  config.ai.apiKey = 'sk-ant-wrong-key';
  try {
    const bad = await student.post(`/ai/conversations/${c.id}/messages`, { content: 'hello' });
    const e = parseSse(bad.text).find((x) => x.event === 'error');
    assert.equal(e.data.code, 'AI_UNAVAILABLE');
    assert.ok(!bad.text.includes('sk-ant'));
  } finally {
    config.ai.apiKey = saved;
  }
});

test('daily limit → 429 before streaming; admin settings + usage; ai.manage only', async () => {
  assert.equal((await teacher.put('/ai/settings', { ai_daily_limit_student: 1 })).status, 403);
  assert.equal((await student.get('/ai/usage')).status, 403);
  assert.equal((await superadmin.put('/ai/settings', { ai_daily_limit_student: 1 })).status, 200);
  const c = (await student.post('/ai/conversations', {})).data;
  const r = await student.post(`/ai/conversations/${c.id}/messages`, { content: 'one more?' });
  assert.equal(r.status, 429);
  assert.equal(r.error.code, 'RATE_LIMITED');
  assert.equal((await student.get('/ai/status')).data.remaining_today, 0);
  const usage = await superadmin.get('/ai/usage?days=7');
  assert.equal(usage.status, 200);
  assert.ok(usage.data.totals.requests >= 3);
  assert.ok(usage.data.top_users.every((u) => !('email' in u)));
  await superadmin.put('/ai/settings', { ai_daily_limit_student: 20 });
});

test('disabled: admin switch off or no key → 503 AI_DISABLED; status still answers', async () => {
  const c = (await student.post('/ai/conversations', {})).data;
  await superadmin.put('/ai/settings', { ai_enabled: false });
  let r = await student.post(`/ai/conversations/${c.id}/messages`, { content: 'hi' });
  assert.equal(r.status, 503);
  assert.equal(r.error.code, 'AI_DISABLED');
  assert.equal((await student.get('/ai/status')).data.reason, 'disabled_by_admin');
  await superadmin.put('/ai/settings', { ai_enabled: true });

  const saved = config.ai.apiKey;
  config.ai.apiKey = '';
  try {
    r = await student.get('/ai/conversations');
    assert.equal(r.status, 503);
    const s = await student.get('/ai/status');
    assert.equal(s.data.enabled, false);
    assert.equal(s.data.reason, 'not_configured');
  } finally {
    config.ai.apiKey = saved;
  }
});
