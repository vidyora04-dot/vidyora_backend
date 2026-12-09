// §32 QA — AI assistant robustness against a local mock of the Messages API (never the real API):
// stalled upstream → AI_TIMEOUT (refunded), learner abort mid-stream is not refunded, escalate obeys the disabled switch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { startServer } from './helpers.js';

const FAKE_KEY = 'sk-ant-test-qa-000000000000000000000000';
const open = new Set();

const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const last = body.messages.at(-1);
    const text = typeof last.content === 'string' ? last.content : last.content.map((b) => b.text).join('');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_qa' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id: 'msg_qa', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    open.add(res);
    res.on('close', () => open.delete(res));
    if (text.includes('STALL')) return; // headers + a first event, then silence
    // SLOW: one delta every 50 ms for a long time
    let i = 0;
    const t = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(t);
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `part ${i} ` } });
      i += 1;
      if (i > 200) { clearInterval(t); res.end(); }
      return undefined;
    }, 50);
    return undefined;
  });
});

let srv; let student; let superadmin; let conv;
before(async () => {
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  process.env.ANTHROPIC_API_KEY = FAKE_KEY;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.AI_STREAM_IDLE_MS = '400';
  srv = await startServer();
  [student, superadmin] = await Promise.all([srv.as('student@vidyora.local'), srv.as('superadmin@vidyora.local')]);
  conv = (await student.post('/ai/conversations', { course_id: srv.q.courseId('neet-complete') })).data;
});
after(async () => {
  await srv.close();
  for (const r of open) r.destroy();
  mock.close();
});

const used = async () => (await student.get('/ai/status')).data.used_today;

test('a stalled upstream stream ends with event: error AI_TIMEOUT and the request is refunded', async () => {
  const before0 = await used();
  const t0 = Date.now();
  const r = await student.post(`/ai/conversations/${conv.id}/messages`, { content: 'STALL please' });
  assert.equal(r.status, 200);
  assert.match(r.text, /event: error\ndata: \{"code":"AI_TIMEOUT"/);
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(await used(), before0);
});

test('a learner aborting mid-answer still uses one request (no quota bypass by aborting)', async () => {
  const before0 = await used();
  const ac = new AbortController();
  const res = await fetch(`${srv.base}/ai/conversations/${conv.id}/messages`, {
    method: 'POST', signal: ac.signal,
    headers: { cookie: student.cookie, origin: srv.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'SLOW answer please' }),
  });
  const reader = res.body.getReader();
  await reader.read(); // first bytes arrived
  ac.abort();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await used(), before0 + 1);
});

test('escalate answers 503 AI_DISABLED when the assistant is switched off', async () => {
  assert.equal((await superadmin.put('/ai/settings', { ai_enabled: false })).status, 200);
  try {
    const r = await student.post(`/ai/conversations/${conv.id}/escalate`, {});
    assert.equal(r.status, 503);
    assert.equal(r.error.code, 'AI_DISABLED');
  } finally {
    await superadmin.put('/ai/settings', { ai_enabled: true });
  }
});
