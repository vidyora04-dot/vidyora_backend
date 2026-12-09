// Claude API call for the study assistant (official @anthropic-ai/sdk). Streams text deltas, then reads usage
// and stop_reason from finalMessage(). The API key comes from env only and is never logged or sent to clients.
import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config/env.js';
import { breaker } from '../../utils/circuitBreaker.js';

// §34: after AI_CIRCUIT_FAILURES (default 5) consecutive provider failures (network, timeout, 429/5xx/overloaded) new
// messages fail fast with AI_UNAVAILABLE for 30 s instead of piling up 2-minute requests.
const aiCircuit = breaker('anthropic', { failureThreshold: Number(process.env.AI_CIRCUIT_FAILURES) || 5, resetMs: 30_000 });
const isProviderFailure = (err) => err instanceof Anthropic.APIConnectionError
  || err instanceof Anthropic.RateLimitError || err instanceof Anthropic.InternalServerError
  || (typeof err?.status === 'number' && err.status >= 500);

let client = null;
let clientKey = null;

export function getClient() {
  const key = `${config.ai.apiKey}|${config.ai.baseURL ?? ''}`;
  if (!client || clientKey !== key) {
    client = new Anthropic({
      apiKey: config.ai.apiKey,
      ...(config.ai.baseURL ? { baseURL: config.ai.baseURL } : {}),
      maxRetries: 2,
      timeout: 120_000,
    });
    clientKey = key;
  }
  return client;
}

/** Request body for messages.stream. Opus 5.5: adaptive thinking (cannot be disabled) + effort from env. */
export function buildParams({ system, messages }) {
  const params = {
    model: config.ai.model,
    max_tokens: config.ai.maxTokens,
    thinking: { type: 'adaptive' },
    output_config: { effort: config.ai.effort },
    system,
    messages,
  };
  if (config.ai.fallbacks === 'default') {
    // Server-side refusal fallback: on a policy decline the API retries on its default fallback model in the same call.
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  return params;
}

/** Opens the stream (beta namespace so the fallbacks parameter + beta header are accepted). */
export function openStream(params) {
  const ticket = aiCircuit.allow();
  if (!ticket) throw new Anthropic.APIConnectionError({ message: 'AI provider circuit open' });
  let stream;
  try {
    stream = getClient().beta.messages.stream(params);
  } catch (err) {
    aiCircuit.release(ticket);
    throw err;
  }
  stream.finalMessage().then(() => aiCircuit.success(ticket), (err) => {
    if (err instanceof Anthropic.APIUserAbortError || !isProviderFailure(err)) aiCircuit.release(ticket);
    else aiCircuit.failure(err, ticket);
  });
  return stream;
}

/** Typed SDK errors → clean SSE error payloads (most specific first). Never includes the key or raw upstream text. */
export function mapError(err) {
  if (err instanceof Anthropic.APIUserAbortError) return null; // client went away
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return { code: 'AI_UNAVAILABLE', message: 'The AI assistant is not configured correctly. Please tell the administrator.' };
  }
  if (err instanceof Anthropic.NotFoundError) {
    return { code: 'AI_UNAVAILABLE', message: 'The configured AI model is not available. Please tell the administrator.' };
  }
  if (err instanceof Anthropic.RateLimitError) return { code: 'AI_BUSY', message: 'The AI service is busy right now. Please try again in a minute.' };
  if (err instanceof Anthropic.OverloadedError) return { code: 'AI_BUSY', message: 'The AI service is overloaded right now. Please try again in a minute.' };
  if (err instanceof Anthropic.BadRequestError || err instanceof Anthropic.ContentTooLargeError) {
    return { code: 'AI_ERROR', message: 'The AI service could not process this message. Try rephrasing it or start a new conversation.' };
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { code: 'AI_TIMEOUT', message: 'The AI service took too long to answer. Please try again.' };
  if (err instanceof Anthropic.APIConnectionError) return { code: 'AI_UNAVAILABLE', message: 'Could not reach the AI service. Please try again later.' };
  if (err instanceof Anthropic.InternalServerError) return { code: 'AI_UNAVAILABLE', message: 'The AI service had a problem. Please try again shortly.' };
  if (err instanceof Anthropic.APIError) return { code: 'AI_ERROR', message: 'The AI service returned an error. Please try again.' };
  return { code: 'AI_ERROR', message: 'Something went wrong while generating the answer. Please try again.' };
}

/** Safe one-line log description (class, HTTP status, request id — no message bodies, no secrets). */
export const describeError = (err) => `${err?.constructor?.name || 'Error'} status=${err?.status ?? '-'} request_id=${err?.requestID ?? '-'}`;
