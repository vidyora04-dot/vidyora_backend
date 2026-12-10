// §38 Google Meet via a connected Google Workspace user (OAuth 2.0 + PKCE, refresh token stored encrypted).
// Meetings: Calendar API events.insert with conferenceData.createRequest (hangoutsMeet).
// Recordings: Meet REST API conferenceRecords → recordings → Drive file (files.get alt=media); fallback: Drive search
// in the user's Drive ("Meet Recordings") by class title and time. Participants: conferenceRecords/*/participants.
import { bases, jsonCall, ProviderError, urlAllowed } from './http.js';

const P = 'google_meet';
export const NAME = 'Google Meet';
export const SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/meetings.space.readonly',
];

export function authorizationUrl({ clientId, redirectUri, state, codeChallenge }) {
  const u = new URL(bases().googleAuth);
  u.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
    code_challenge: codeChallenge, code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

const tokenRequest = async (form) => {
  const j = await jsonCall(P, bases().googleToken, { method: 'POST', form });
  if (!j?.access_token) throw new ProviderError('Google: token response had no access_token', { provider: P });
  return j;
};

export const exchangeCode = ({ clientId, clientSecret, code, redirectUri, codeVerifier }) => tokenRequest({
  grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code_verifier: codeVerifier,
});

/** Access token from the stored refresh token. */
export async function fetchToken(c) {
  if (!c.refresh_token) throw new ProviderError('Google Meet is not connected (no Google account)', { provider: P, code: 'not_connected' });
  const j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id, client_secret: c.client_secret });
  return { access_token: j.access_token, expires_in: Number(j.expires_in) || 3600, refresh_token: j.refresh_token || null, scope: j.scope || '' };
}

export async function revoke(token) {
  try {
    await jsonCall(P, bases().googleRevoke, { method: 'POST', form: { token } });
    return true;
  } catch { return false; }
}

/** Email of the consenting user from the id_token (received directly from Google's token endpoint over TLS). */
export function emailFromIdToken(idToken) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email.slice(0, 254) : null;
  } catch { return null; }
}

export async function test(ctx) {
  const token = await ctx.token();
  await jsonCall(P, `${bases().calendar}/calendars/primary/events?maxResults=1&singleEvents=true`, { token });
  return { account: ctx.creds.connected_account };
}

// Calendar event ids: base32hex (a-v, 0-9), 5..1024 chars. Deterministic per row + version → a retried create after a
// crash gets 409 and re-reads the same event instead of creating a duplicate.
const eventId = (row) => `vcls${String(row.id).padStart(6, '0')}v${row.sync_version}`;

const eventBody = (cls) => ({
  summary: String(cls.title).slice(0, 200),
  description: `${cls.batch_name || ''} · VIDYORA live class`,
  start: { dateTime: new Date(cls.starts_at).toISOString(), timeZone: 'Asia/Kolkata' },
  end: { dateTime: new Date(Date.parse(cls.starts_at) + cls.duration_min * 60_000).toISOString(), timeZone: 'Asia/Kolkata' },
  guestsCanSeeOtherGuests: false,
  guestsCanInviteOthers: false,
  reminders: { useDefault: false },
});

function meetingFromEvent(ev) {
  const video = (ev.conferenceData?.entryPoints || []).find((e) => e.entryPointType === 'video');
  const join = ev.hangoutLink || video?.uri || null;
  if (!join) throw new ProviderError('Google is still creating the Meet link; retrying', { provider: P, retryable: true, code: 'conference_pending' });
  return { external_id: ev.id, join_url: join, meeting_code: ev.conferenceData?.conferenceId || null, extra: { calendar: 'primary' } };
}

export async function createMeeting(ctx, cls, row) {
  const token = await ctx.token();
  const id = eventId(row);
  const url = `${bases().calendar}/calendars/primary/events?conferenceDataVersion=1&sendUpdates=none`;
  const body = { id, ...eventBody(cls), conferenceData: { createRequest: { requestId: `vidyora-${id}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } } };
  let ev;
  try {
    ev = await jsonCall(P, url, { method: 'POST', token, body });
  } catch (err) {
    if (err.status !== 409) throw err;
    ev = await jsonCall(P, `${bases().calendar}/calendars/primary/events/${id}`, { token }); // created by an earlier attempt
  }
  if (!ev.hangoutLink && !ev.conferenceData?.entryPoints) {
    ev = await jsonCall(P, `${bases().calendar}/calendars/primary/events/${encodeURIComponent(ev.id)}?conferenceDataVersion=1`, { token });
  }
  return meetingFromEvent(ev);
}

export async function updateMeeting(ctx, row, cls) {
  const token = await ctx.token();
  const ev = await jsonCall(P, `${bases().calendar}/calendars/primary/events/${encodeURIComponent(row.external_id)}?conferenceDataVersion=1&sendUpdates=none`, { method: 'PATCH', token, body: eventBody(cls) });
  const m = ev?.hangoutLink ? meetingFromEvent(ev) : null;
  return m ? { join_url: m.join_url } : {};
}

export async function deleteMeeting(ctx, row) {
  if (!row.external_id) return;
  const token = await ctx.token();
  await jsonCall(P, `${bases().calendar}/calendars/primary/events/${encodeURIComponent(row.external_id)}?sendUpdates=none`, { method: 'DELETE', token, okStatuses: [404, 410] });
}

/** The organiser opens the normal Meet link signed in to the connected account (it is then the host). */
export const hostUrl = async (ctx, row) => row.join_url;

export const downloadAllowed = (url) => urlAllowed(url, ['googleapis.com'], [bases().drive]);

async function conferenceRecords(token, code) {
  const filter = encodeURIComponent(`space.meeting_code = "${String(code).replace(/[^a-z0-9-]/gi, '')}"`);
  const j = await jsonCall(P, `${bases().meet}/conferenceRecords?filter=${filter}&pageSize=10`, { token });
  return (j?.conferenceRecords || []).sort((a, b) => Date.parse(b.startTime || 0) - Date.parse(a.startTime || 0));
}

const driveFile = (token, fileId, extra = {}) => ({
  ref: `drive:${fileId}`,
  url: `${bases().drive}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
  headers: { authorization: `Bearer ${token}` },
  ...extra,
});

const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export async function findRecordings(ctx, row, cls) {
  const token = await ctx.token();
  const out = [];
  let meetApiWorked = false;
  if (row.meeting_code) {
    try {
      for (const rec of await conferenceRecords(token, row.meeting_code)) {
        const j = await jsonCall(P, `${bases().meet}/${rec.name}/recordings`, { token });
        meetApiWorked = true;
        for (const r of j?.recordings || []) {
          if (r.state !== 'FILE_GENERATED' || !r.driveDestination?.file) continue;
          out.push(driveFile(token, r.driveDestination.file, {
            recorded_at: r.startTime || rec.startTime || null,
            duration_sec: r.startTime && r.endTime ? Math.round((Date.parse(r.endTime) - Date.parse(r.startTime)) / 1000) : null,
          }));
        }
      }
      meetApiWorked = true;
    } catch (err) {
      if (!(err.status === 403 || err.status === 404 || err.status === 400)) throw err; // Meet API not enabled → Drive search
    }
  }
  if (out.length || meetApiWorked) return out;
  // Fallback: Meet saves recordings to the organiser's "Meet Recordings" Drive folder named after the event title.
  const from = new Date(Date.parse(cls.starts_at) - 15 * 60_000).toISOString();
  const query = `mimeType = 'video/mp4' and trashed = false and name contains '${q(String(cls.title).slice(0, 80))}' and createdTime > '${from}'`;
  const j = await jsonCall(P, `${bases().drive}/files?q=${encodeURIComponent(query)}&fields=files(id,name,size,createdTime)&orderBy=createdTime&pageSize=5`, { token });
  return (j?.files || []).map((f) => driveFile(token, f.id, { size: Number(f.size) || null, recorded_at: f.createdTime || null }));
}

export async function participants(ctx, row) {
  const token = await ctx.token();
  if (!row.meeting_code) return [];
  const out = [];
  for (const rec of await conferenceRecords(token, row.meeting_code)) {
    const j = await jsonCall(P, `${bases().meet}/${rec.name}/participants?pageSize=250`, { token });
    for (const p of j?.participants || []) {
      const u = p.signedinUser || p.anonymousUser || p.phoneUser || {};
      const s = p.earliestStartTime; const e = p.latestEndTime;
      out.push({ name: u.displayName || '', email: null, joined_at: s || null, left_at: e || null, seconds: s && e ? Math.max(0, Math.round((Date.parse(e) - Date.parse(s)) / 1000)) : 0 });
    }
  }
  return out;
}
