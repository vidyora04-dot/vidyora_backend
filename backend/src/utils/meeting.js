// Where "Join class" should take a user (§22): VIDYORA Live unless the class carries a custom external link
// or the site setting meeting_provider is 'jitsi'. Auto-generated Jitsi rooms (Vidyora-xxxx) are kept in
// meeting_url so switching the provider back to Jitsi works without data changes.
// §38: a class with a provider meeting (class_meetings row: Zoom / Google Meet / Teams) reports that provider; its
// join_url is the provider's attendee link once the meeting exists (null while it is being created or failed).
import { db } from '../db/connection.js';
import { meetingProvider } from './appSettings.js';

const AUTO_JITSI = /^https:\/\/meet\.jit\.si\/Vidyora-[A-Za-z0-9_-]{16}$/;

export const liveRoomPath = (classId) => `/portal/live?class=${classId}`;
export const isAutoJitsi = (url) => AUTO_JITSI.test(String(url || ''));
const isBlank = (url) => !url || String(url).trim() === '' || String(url).trim() === '#';

export const INTEGRATION_PROVIDERS = ['zoom', 'google_meet', 'teams'];
export const PROVIDER_NAMES = { zoom: 'Zoom', google_meet: 'Google Meet', teams: 'Microsoft Teams' };

/** The class's provider-meeting row (§38) or null. One indexed lookup (class_id is UNIQUE). */
export function classMeetingRow(classId) {
  if (classId == null) return null;
  return db.prepare('SELECT * FROM class_meetings WHERE class_id = ?').get(classId) || null;
}

const STATUS = { synced: 'ready', pending: 'pending', failed: 'failed', deleted: 'deleted' };
/** Staff-facing meeting state (§38.4). Never contains host links or secrets. */
export function meetingShape(m) {
  if (!m) return null;
  const deleting = m.sync_action === 'delete';
  return {
    provider: m.provider,
    provider_name: PROVIDER_NAMES[m.provider] || m.provider,
    status: deleting && m.sync_status === 'synced' ? 'deleted' : (STATUS[m.sync_status] || m.sync_status),
    action: m.sync_action,
    error: m.sync_error ?? null,
    external_id: m.external_id ?? null,
    sync_attempts: m.sync_attempts,
    recording_status: m.recording_status,
    recording_error: m.recording_error ?? null,
    recording_id: m.recording_id ?? null,
    updated_at: m.updated_at,
  };
}

/** Attendee link of a ready provider meeting, else null. */
export const providerJoinUrl = (m) => (m && m.sync_status === 'synced' && m.sync_action !== 'delete' && m.join_url ? m.join_url : null);

/** { join_url, meeting_provider, meeting } for a class row (id + meeting_url). */
export function joinInfo(c, provider = meetingProvider()) {
  const m = classMeetingRow(c.id);
  if (m) return { join_url: providerJoinUrl(m), meeting_provider: m.provider, meeting: meetingShape(m) };
  if (!isBlank(c.meeting_url) && !isAutoJitsi(c.meeting_url)) return { join_url: c.meeting_url, meeting_provider: 'external', meeting: null };
  if (provider === 'jitsi' && !isBlank(c.meeting_url)) return { join_url: c.meeting_url, meeting_provider: 'jitsi', meeting: null };
  return { join_url: liveRoomPath(c.id), meeting_provider: 'vidyora_live', meeting: null };
}
