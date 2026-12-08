import * as service from './ai.service.js';
import { buildParams, describeError, mapError, openStream } from './ai.claude.js';
import { MAX_TOKENS_NOTE, REFUSAL_MESSAGE } from './ai.prompt.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { askDoubt } from '../student/student.service.js';

export const status = (req, res) => ok(res, service.status(req.user));

export function listConversations(req, res) {
  service.assertEnabled();
  const { rows, meta } = service.listConversations(req.user, getPagination(req.query));
  return ok(res, rows, meta);
}

export function createConversation(req, res) {
  service.assertEnabled();
  return created(res, service.createConversation(req.user, req.body));
}

export function getConversation(req, res) {
  service.assertEnabled();
  return ok(res, service.getConversation(req.user, req.valid.params.id));
}

export function deleteConversation(req, res) {
  service.assertEnabled();
  return ok(res, service.deleteConversation(req.user, req.valid.params.id));
}

/**
 * POST /ai/conversations/:id/messages → Server-Sent Events:
 *   event: delta {text} … then event: done {message_id, user_message_id, content, stop_reason, usage}
 *   or event: error {code, message}. `done.content` is the authoritative stored text (on a refusal it replaces
 *   whatever was streamed). Pre-stream failures (503 / 404 / 403 / 429 / 400) are normal JSON errors.
 */
export async function sendMessage(req, res) {
  const turn = service.prepareTurn(req.user, req.valid.params.id, req.body.content); // throws JSON errors before streaming

  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const send = (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);

  let stream = null;
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableFinished) {
      clientGone = true;
      stream?.abort();
    }
  });

  let streamed = '';
  try {
    stream = openStream(buildParams(turn));
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        streamed += event.delta.text;
        send('delta', { text: event.delta.text });
      }
    }
    const final = await stream.finalMessage();
    let content = final.content.filter((b) => b.type === 'text').map((b) => b.text).join('') || streamed;
    if (final.stop_reason === 'refusal') {
      content = REFUSAL_MESSAGE; // discard any partial output of a declined answer
    } else if (final.stop_reason === 'max_tokens') {
      content += MAX_TOKENS_NOTE;
      send('delta', { text: MAX_TOKENS_NOTE });
    }
    const u = final.usage || {};
    const usage = {
      input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      output_tokens: u.output_tokens ?? 0,
      cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    };
    const messageId = service.saveAssistantMessage(req.user, turn.conversation.id, content, usage.input_tokens, usage.output_tokens);
    audit(req, 'ai.message', 'ai_conversation', turn.conversation.id, { stop_reason: final.stop_reason, ...usage });
    send('done', { message_id: messageId, user_message_id: turn.userMessageId, content, stop_reason: final.stop_reason, usage, ai_generated: true });
  } catch (err) {
    service.refundRequest(req.user.id); // failed calls do not use up the daily quota
    const payload = mapError(err);
    if (!clientGone && payload) {
      console.error(`[ai] request failed: ${describeError(err)} [${req.id || '-'}]`);
      send('error', payload);
    }
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
}

export function escalate(req, res) {
  const draft = service.escalationDraft(req.user, req.valid.params.id, req.body?.message_id);
  const doubt = askDoubt(req.user.id, draft);
  audit(req, 'ai.escalate', 'doubt', doubt.id, { conversation_id: req.valid.params.id });
  return created(res, doubt);
}

export const usage = (req, res) => ok(res, service.usage(req.valid.query.days));
export const getSettings = (req, res) => ok(res, service.getSettings());

export function updateSettings(req, res) {
  const { settings, changed } = service.updateSettings(req.body);
  audit(req, 'ai.settings.update', 'settings', null, { changed });
  return ok(res, settings);
}
