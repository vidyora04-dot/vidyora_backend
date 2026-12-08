// Where "Join class" should take a user (§22): VIDYORA Live unless the class carries a custom external link
// or the site setting meeting_provider is 'jitsi'. Auto-generated Jitsi rooms (Vidyora-xxxx) are kept in
// meeting_url so switching the provider back to Jitsi works without data changes.
import { meetingProvider } from './appSettings.js';

const AUTO_JITSI = /^https:\/\/meet\.jit\.si\/Vidyora-[A-Za-z0-9_-]{16}$/;

export const liveRoomPath = (classId) => `/portal/live.html?class=${classId}`;
export const isAutoJitsi = (url) => AUTO_JITSI.test(String(url || ''));
const isBlank = (url) => !url || String(url).trim() === '' || String(url).trim() === '#';

/** { join_url, meeting_provider:'vidyora_live'|'jitsi'|'external' } for a class row (id + meeting_url). */
export function joinInfo(c, provider = meetingProvider()) {
  if (!isBlank(c.meeting_url) && !isAutoJitsi(c.meeting_url)) return { join_url: c.meeting_url, meeting_provider: 'external' };
  if (provider === 'jitsi' && !isBlank(c.meeting_url)) return { join_url: c.meeting_url, meeting_provider: 'jitsi' };
  return { join_url: liveRoomPath(c.id), meeting_provider: 'vidyora_live' };
}
