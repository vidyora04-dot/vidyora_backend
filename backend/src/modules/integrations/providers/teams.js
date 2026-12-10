// §38 Microsoft Teams via Microsoft Graph with an Entra ID app (client credentials) + application access policy.
// Meetings: POST /users/{organizer}/onlineMeetings/createOrGet (externalId → idempotent), PATCH/DELETE onlineMeetings/{id}.
// Recordings: GET …/onlineMeetings/{id}/recordings → …/recordings/{rid}/content. Attendance: …/attendanceReports.
import { bases, jsonCall, ProviderError, urlAllowed } from './http.js';

const P = 'teams';
export const NAME = 'Microsoft Teams';
export const SCOPES = ['OnlineMeetings.ReadWrite.All', 'OnlineMeetingRecording.Read.All', 'OnlineMeetingArtifact.Read.All'];

export async function fetchToken(c) {
  const j = await jsonCall(P, `${bases().msLogin}/${encodeURIComponent(c.tenant_id)}/oauth2/v2.0/token`, {
    method: 'POST',
    form: { client_id: c.client_id, client_secret: c.client_secret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' },
  });
  if (!j?.access_token) throw new ProviderError('Microsoft: token response had no access_token', { provider: P });
  return { access_token: j.access_token, expires_in: Number(j.expires_in) || 3600 };
}

const meetings = (c) => `${bases().graph}/users/${encodeURIComponent(c.host_user)}/onlineMeetings`;

export async function test(ctx) {
  const token = await ctx.token();
  // Needs OnlineMeetings.*.All + the application access policy for the organiser: 403 means the policy is missing.
  const probe = encodeURIComponent("JoinWebUrl eq 'https://teams.microsoft.com/l/meetup-join/vidyora-connection-test'");
  try {
    await jsonCall(P, `${meetings(ctx.creds)}?$filter=${probe}`, { token, okStatuses: [404] });
  } catch (err) {
    if (err.status === 403) err.message = 'Microsoft: access denied — grant admin consent and the Teams application access policy for the organiser';
    throw err;
  }
  return { account: ctx.creds.host_user };
}

const meetingBody = (cls) => ({
  subject: String(cls.title).slice(0, 200),
  startDateTime: new Date(cls.starts_at).toISOString(),
  endDateTime: new Date(Date.parse(cls.starts_at) + cls.duration_min * 60_000).toISOString(),
});

export async function createMeeting(ctx, cls, row) {
  const token = await ctx.token();
  const j = await jsonCall(P, `${meetings(ctx.creds)}/createOrGet`, {
    method: 'POST', token,
    body: {
      externalId: `vidyora-class-${row.id}-v${row.sync_version}`, ...meetingBody(cls),
      participants: { attendees: [] },
      lobbyBypassSettings: { scope: 'organization', isDialInBypassEnabled: false },
      recordAutomatically: true,
    },
  });
  const join = j?.joinWebUrl || j?.joinUrl;
  if (!j?.id || !join) throw new ProviderError('Microsoft: meeting was not created (no id/join link)', { provider: P, retryable: true });
  return { external_id: j.id, join_url: join, meeting_code: j.joinMeetingIdSettings?.joinMeetingId || null, extra: null };
}

export async function updateMeeting(ctx, row, cls) {
  const token = await ctx.token();
  await jsonCall(P, `${meetings(ctx.creds)}/${encodeURIComponent(row.external_id)}`, { method: 'PATCH', token, body: meetingBody(cls) });
  return {};
}

export async function deleteMeeting(ctx, row) {
  if (!row.external_id) return;
  const token = await ctx.token();
  await jsonCall(P, `${meetings(ctx.creds)}/${encodeURIComponent(row.external_id)}`, { method: 'DELETE', token, okStatuses: [404] });
}

/** The organiser opens the meeting link signed in to their Microsoft 365 account. */
export const hostUrl = async (ctx, row) => row.join_url;

export const downloadAllowed = (url) => urlAllowed(url, ['graph.microsoft.com'], [bases().graph]);

export async function findRecordings(ctx, row) {
  const token = await ctx.token();
  const base = `${meetings(ctx.creds)}/${encodeURIComponent(row.external_id)}/recordings`;
  const j = await jsonCall(P, base, { token, okStatuses: [404] });
  if (!j || j.__status === 404) return [];
  return (j.value || [])
    .sort((a, b) => Date.parse(b.createdDateTime || 0) - Date.parse(a.createdDateTime || 0))
    .map((r) => ({
      ref: `teams:${r.id}`,
      url: `${base}/${encodeURIComponent(r.id)}/content`,
      headers: { authorization: `Bearer ${token}` },
      size: null,
      recorded_at: r.createdDateTime || null,
      duration_sec: r.endDateTime && r.createdDateTime ? Math.round((Date.parse(r.endDateTime) - Date.parse(r.createdDateTime)) / 1000) : null,
    }));
}

export async function participants(ctx, row) {
  const token = await ctx.token();
  const base = `${meetings(ctx.creds)}/${encodeURIComponent(row.external_id)}/attendanceReports`;
  const reports = (await jsonCall(P, base, { token }))?.value || [];
  const out = [];
  for (const rep of reports.slice(0, 5)) {
    const recs = (await jsonCall(P, `${base}/${encodeURIComponent(rep.id)}/attendanceRecords`, { token }))?.value || [];
    for (const r of recs) {
      const iv = r.attendanceIntervals || [];
      out.push({
        name: r.identity?.displayName || '', email: r.emailAddress || null,
        joined_at: iv[0]?.joinDateTime || null, left_at: iv[iv.length - 1]?.leaveDateTime || null,
        seconds: Number(r.totalAttendanceInSeconds) || 0,
      });
    }
  }
  return out;
}
