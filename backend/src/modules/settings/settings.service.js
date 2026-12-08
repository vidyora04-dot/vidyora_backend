import { db, transaction } from '../../db/connection.js';
import { SETTINGS_DEFAULTS } from '../../db/migrate.js';
import { V3_SETTINGS_DEFAULTS } from '../../db/migrate-v3.js';

export const SETTING_KEYS = Object.keys(SETTINGS_DEFAULTS);
// v3: staff-only settings (never in GET /public/settings). AI keys are managed via /ai/settings.
export const PRIVATE_SETTING_KEYS = { reminder_minutes_before: V3_SETTINGS_DEFAULTS.reminder_minutes_before };

/** All site settings as an object; unset keys are '' (org_name/tagline fall back to brand defaults). */
export function getAll(includePrivate = false) {
  const stored = Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
  const out = {};
  for (const k of SETTING_KEYS) {
    let v = stored[k] ?? '';
    if (v === '' && (k === 'org_name' || k === 'tagline')) v = SETTINGS_DEFAULTS[k];
    out[k] = String(v);
  }
  if (includePrivate) for (const [k, d] of Object.entries(PRIVATE_SETTING_KEYS)) out[k] = String(stored[k] ?? d);
  return out;
}

export function update(data) {
  const changed = [...SETTING_KEYS, ...Object.keys(PRIVATE_SETTING_KEYS)].filter((k) => data[k] !== undefined);
  transaction(() => {
    const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const k of changed) up.run(k, String(data[k]));
  });
  return { settings: getAll(true), changed };
}
