// Read single site settings with typed fallbacks (v4 keys: meeting_provider, recording_quota_gb, recording_retention_days).
import { db } from '../db/connection.js';
import { requestContext } from './logger.js';

export const V4_SETTING_DEFAULTS = {
  meeting_provider: 'vidyora_live',
  recording_quota_gb: '50',
  recording_retention_days: '0',
};

export function getSetting(key) {
  // §34.x: memoised for the duration of ONE read-only (GET/HEAD) request — list endpoints call meetingProvider() once
  // per class row. Never across requests, so an edit is visible to the next request at once, on every instance.
  const ctx = requestContext.getStore();
  const memo = ctx && (ctx.method === 'GET' || ctx.method === 'HEAD') ? ctx : null;
  if (memo?.settings?.has(key)) return memo.settings.get(key);
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  const v = row?.value;
  const out = v === undefined || v === null || v === '' ? (V4_SETTING_DEFAULTS[key] ?? '') : String(v);
  if (memo) (memo.settings ||= new Map()).set(key, out);
  return out;
}

export const meetingProvider = () => (getSetting('meeting_provider') === 'jitsi' ? 'jitsi' : 'vidyora_live');

export function recordingQuotaBytes() {
  const gb = Number.parseFloat(getSetting('recording_quota_gb'));
  return Math.round((Number.isFinite(gb) && gb > 0 ? gb : 50) * 1024 ** 3);
}

export function recordingRetentionDays() {
  const d = Number.parseInt(getSetting('recording_retention_days'), 10);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

/** GET /settings/media → typed values. */
export function mediaSettings() {
  return {
    meeting_provider: meetingProvider(),
    recording_quota_gb: Number.parseFloat(getSetting('recording_quota_gb')) || 50,
    recording_retention_days: recordingRetentionDays(),
  };
}

/** PUT /settings/media (partial). Values are stored as strings in the shared settings table. */
export function updateMediaSettings(d) {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const changed = [];
  for (const k of Object.keys(V4_SETTING_DEFAULTS)) {
    if (d[k] === undefined) continue;
    up.run(k, String(d[k]));
    changed.push(k);
  }
  return { settings: mediaSettings(), changed };
}
