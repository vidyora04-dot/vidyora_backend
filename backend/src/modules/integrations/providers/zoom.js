// §38 Zoom (Server-to-Server OAuth). Docs: https://developers.zoom.us/docs/internal-apps/s2s-oauth/ ,
// meetings API (POST /users/{userId}/meetings, PATCH/DELETE/GET /meetings/{id}), cloud recordings
// (GET /meetings/{id}/recordings), report participants (GET /report/meetings/{id}/participants).
import { bases, jsonCall, ProviderError, urlAllowed } from './http.js';

const P = 'zoom';
export const NAME = 'Zoom';
export const SCOPES = ['meeting:read:admin', 'meeting:write:admin', 'recording:read:admin', 'report:read:admin'];

export async function fetchToken(c) {
  const basic = Buffer.from(`${c.client_id}:${c.client_secret}`).toString('base64');
  const url = `${bases().zoomOauth}/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(c.account_id)}`;
  const j = await jsonCall(P, url, { method: 'POST', headers: { authorization: `Basic ${basic}` }, form: {} });
  if (!j?.access_token) throw new ProviderError('Zoom: token response had no access_token', { provider: P });
  return { access_token: j.access_token, expires_in: Number(j.expires_in) || 3600, scope: j.scope || '' };
}

const host = (c) => encodeURIComponent(c.host_user || 'me');

export async function test(ctx) {
  const token = await ctx.token();
  await jsonCall(P, `${bases().zoomApi}/users/${host(ctx.creds)}/meetings?type=scheduled&page_size=1`, { token });
  return { account: ctx.creds.host_user };
}

const meetingBody = (cls) => ({
  topic: String(cls.title).slice(0, 200),
  type: 2,
  start_time: new Date(cls.starts_at).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  duration: cls.duration_min,
  timezone: 'Asia/Kolkata',
  agenda: `${cls.batch_name || ''} · VIDYORA`.slice(0, 2000),
});

export async function createMeeting(ctx, cls) {
  const token = await ctx.token();
  const j = await jsonCall(P, `${bases().zoomApi}/users/${host(ctx.creds)}/meetings`, {
    method: 'POST', token,
    body: {
      ...meetingBody(cls),
      settings: {
        join_before_host: false, waiting_room: true, mute_upon_entry: true, approval_type: 2,
        auto_recording: 'cloud', host_video: true, participant_video: false, meeting_authentication: false,
      },
    },
  });
  if (!j?.id || !j.join_url) throw new ProviderError('Zoom: meeting was not created (no id/join_url)', { provider: P, retryable: true });
  // start_url is a host credential (embeds a ZAK token): deliberately NOT stored — fetched fresh by hostUrl().
  return { external_id: String(j.id), join_url: j.join_url, meeting_code: String(j.id), extra: { uuid: j.uuid || null } };
}

export async function updateMeeting(ctx, row, cls) {
  const token = await ctx.token();
  await jsonCall(P, `${bases().zoomApi}/meetings/${encodeURIComponent(row.external_id)}`, { method: 'PATCH', token, body: meetingBody(cls) });
  return {};
}

export async function deleteMeeting(ctx, row) {
  if (!row.external_id) return;
  const token = await ctx.token();
  await jsonCall(P, `${bases().zoomApi}/meetings/${encodeURIComponent(row.external_id)}?schedule_for_reminder=false`, { method: 'DELETE', token, okStatuses: [404] });
}

export async function hostUrl(ctx, row) {
  const token = await ctx.token();
  const j = await jsonCall(P, `${bases().zoomApi}/meetings/${encodeURIComponent(row.external_id)}`, { token });
  if (!j?.start_url) throw new ProviderError('Zoom did not return a host link', { provider: P });
  return j.start_url;
}

export const downloadAllowed = (url) => urlAllowed(url, ['zoom.us', 'zoom.com', 'zoomgov.com'], [bases().zoomApi, bases().zoomOauth]);

const PREFERRED = ['shared_screen_with_speaker_view', 'shared_screen_with_gallery_view', 'shared_screen', 'active_speaker', 'gallery_view', 'speaker_view'];

/** Completed MP4 cloud recordings of the meeting's latest instance, best view first. [] when none (yet). */
export async function findRecordings(ctx, row) {
  const token = await ctx.token();
  const j = await jsonCall(P, `${bases().zoomApi}/meetings/${encodeURIComponent(row.external_id)}/recordings`, { token, okStatuses: [404] });
  if (!j || j.__status === 404) return [];
  const files = (j.recording_files || []).filter((f) => String(f.file_type || '').toUpperCase() === 'MP4' && (!f.status || f.status === 'completed') && f.download_url);
  files.sort((a, b) => {
    const ra = PREFERRED.indexOf(a.recording_type); const rb = PREFERRED.indexOf(b.recording_type);
    return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb) || (Number(b.file_size) || 0) - (Number(a.file_size) || 0);
  });
  return files.map((f) => ({
    ref: String(f.id || `${j.uuid}:${f.recording_type}`),
    url: f.download_url,
    headers: { authorization: `Bearer ${token}` },
    size: Number(f.file_size) || null,
    recorded_at: f.recording_start || j.start_time || null,
    duration_sec: f.recording_start && f.recording_end ? Math.max(0, Math.round((Date.parse(f.recording_end) - Date.parse(f.recording_start)) / 1000)) : (Number(j.duration) * 60 || null),
  }));
}

/** Participants report (paid plans + report:read:admin). */
export async function participants(ctx, row) {
  const token = await ctx.token();
  const out = [];
  let next = '';
  for (let page = 0; page < 10; page += 1) {
    const j = await jsonCall(P, `${bases().zoomApi}/report/meetings/${encodeURIComponent(row.external_id)}/participants?page_size=300${next ? `&next_page_token=${encodeURIComponent(next)}` : ''}`, { token });
    for (const p of j?.participants || []) {
      out.push({ name: p.name || '', email: p.user_email || null, joined_at: p.join_time || null, left_at: p.leave_time || null, seconds: Number(p.duration) || 0 });
    }
    next = j?.next_page_token || '';
    if (!next) break;
  }
  return out;
}
