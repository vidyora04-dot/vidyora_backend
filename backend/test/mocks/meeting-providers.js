// §38 local mock of Zoom (S2S OAuth + meetings/recordings/report), Google (OAuth + Calendar + Meet REST + Drive) and
// Microsoft (Entra token + Graph onlineMeetings/recordings/attendance). Used by backend/test/integrations*.test.js and
// qa/specs/integrations.js — no real accounts, no internet.
//   const mock = await startProviderMock();  →  { base, env, creds, state, addRecording, setParticipants, failNext, close }
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/db/fixtures/sample-lesson.webm');

export const CREDS = {
  zoom: { account_id: 'MockAcct_123', client_id: 'MockZoomClient', client_secret: 'zoom-secret-0123456789', webhook_secret: 'zoom-webhook-secret-abcdef', host_user: 'host@school.example' },
  google_meet: { client_id: '1234-mock.apps.googleusercontent.com', client_secret: 'GOCSPX-mock-secret-123' },
  teams: { tenant_id: '11111111-2222-3333-4444-555555555555', client_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', client_secret: 'teams~secret~value~0123', organizer: 'organiser@school.example' },
};

const readBody = (req) => new Promise((res) => { const p = []; req.on('data', (d) => p.push(d)); req.on('end', () => res(Buffer.concat(p))); });
const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(body === undefined ? '' : JSON.stringify(body)); };
const end = (res, status) => { res.writeHead(status); res.end(); };

export async function startProviderMock() {
  const video = fs.readFileSync(FIXTURE);
  const state = {
    zoom: new Map(), google_meet: new Map(), teams: new Map(), // external id → meeting
    tokens: { zoom: 0, google_meet: 0, teams: 0 },
    calls: [], // [method, path] log
    downloads: [], // { provider, ref, range }
    fail: [], // queued failures { provider, match, status, body, count }
    google: { challenge: null, revoked: [], refresh: 'mock-google-refresh-1' },
    recordingBytes: video,
  };
  let seq = 1000;
  let base = '';
  const failFor = (provider, method, p) => {
    const f = state.fail.find((x) => x.provider === provider && x.count > 0 && (!x.match || x.match.test(`${method} ${p}`)));
    if (!f) return null;
    f.count -= 1;
    return f;
  };
  const bearer = (req, prefix) => (req.headers.authorization || '').startsWith(`Bearer ${prefix}`);

  function sendFile(req, res, bytes) {
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m) {
      const start = Number(m[1]);
      if (start >= bytes.length) { res.writeHead(416, { 'content-range': `bytes */${bytes.length}` }); return res.end(); }
      res.writeHead(206, { 'content-type': 'video/mp4', 'content-length': bytes.length - start, 'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}` });
      return res.end(bytes.subarray(start));
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': bytes.length });
    return res.end(bytes);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const body = await readBody(req);
    state.calls.push([req.method, p]);
    const provider = p.startsWith('/zoom') ? 'zoom' : p.startsWith('/google') ? 'google_meet' : p.startsWith('/ms') ? 'teams' : null;
    const f = provider && failFor(provider, req.method, p);
    if (f) return json(res, f.status, f.body ?? { error: { code: 'mock', message: `mock failure ${f.status}` } });
    let m;

    // ---------------- Zoom ----------------
    if (p === '/zoom/oauth/token' && req.method === 'POST') {
      const c = CREDS.zoom;
      const ok = req.headers.authorization === `Basic ${Buffer.from(`${c.client_id}:${c.client_secret}`).toString('base64')}`
        && url.searchParams.get('grant_type') === 'account_credentials' && url.searchParams.get('account_id') === c.account_id;
      if (!ok) return json(res, 400, { reason: 'Invalid client_id or client_secret', error: 'invalid_client' });
      state.tokens.zoom += 1;
      return json(res, 200, { access_token: `zoom-at-${state.tokens.zoom}`, token_type: 'bearer', expires_in: 3600, scope: 'meeting:write:admin' });
    }
    if (p.startsWith('/zoom/rec/download/')) {
      if (!bearer(req, 'zoom-at-')) return json(res, 401, { code: 124, message: 'Invalid access token.' });
      const ref = decodeURIComponent(p.split('/').pop());
      state.downloads.push({ provider: 'zoom', ref, range: req.headers.range || null });
      const mt = [...state.zoom.values()].find((x) => x.recordings?.some((r) => r.id === ref));
      const r = mt?.recordings.find((x) => x.id === ref);
      return r ? sendFile(req, res, r.bytes) : json(res, 404, { code: 3301, message: 'File not found' });
    }
    if (p.startsWith('/zoom/v2/')) {
      if (!bearer(req, 'zoom-at-')) return json(res, 401, { code: 124, message: 'Invalid access token.' });
      const q = p.slice('/zoom/v2'.length);
      if ((m = /^\/users\/([^/]+)\/meetings$/.exec(q))) {
        if (decodeURIComponent(m[1]) !== CREDS.zoom.host_user) return json(res, 404, { code: 1001, message: 'User does not exist.' });
        if (req.method === 'GET') return json(res, 200, { meetings: [], total_records: 0 });
        const b = JSON.parse(body.toString() || '{}');
        const id = String(84000000000 + (seq += 1));
        const mt = { id, topic: b.topic, start_time: b.start_time, duration: b.duration, settings: b.settings, deleted: false, status: 'waiting',
          join_url: `${base}/zoom/j/${id}?pwd=mockpwd`, start_url: `${base}/zoom/s/${id}?zak=host-secret-${id}`, recordings: [], participants: [] };
        state.zoom.set(id, mt);
        return json(res, 201, { id: Number(id), uuid: `uuid-${id}==`, join_url: mt.join_url, start_url: mt.start_url, password: 'mockpwd', topic: b.topic });
      }
      if ((m = /^\/meetings\/(\d+)(\/recordings)?$/.exec(q))) {
        const mt = state.zoom.get(m[1]);
        if (!mt || mt.deleted) return json(res, 404, { code: 3001, message: 'Meeting does not exist.' });
        if (m[2]) {
          if (!mt.recordings.length) return json(res, 404, { code: 3301, message: 'This recording does not exist.' });
          return json(res, 200, { uuid: `uuid-${mt.id}==`, id: Number(mt.id), start_time: mt.start_time, duration: mt.duration,
            recording_files: mt.recordings.map((r) => ({ id: r.id, file_type: r.file_type || 'MP4', file_extension: 'MP4', file_size: r.bytes.length, status: 'completed',
              recording_type: r.recording_type || 'shared_screen_with_speaker_view', recording_start: mt.start_time, recording_end: mt.start_time,
              download_url: `${base}/zoom/rec/download/${encodeURIComponent(r.id)}` })) });
        }
        if (req.method === 'GET') return json(res, 200, { id: Number(mt.id), topic: mt.topic, join_url: mt.join_url, start_url: mt.start_url, start_time: mt.start_time });
        if (req.method === 'PATCH') { Object.assign(mt, JSON.parse(body.toString() || '{}')); return end(res, 204); }
        if (req.method === 'DELETE') { mt.deleted = true; mt.status = 'deleted'; return end(res, 204); }
      }
      if ((m = /^\/report\/meetings\/(\d+)\/participants$/.exec(q))) {
        const mt = state.zoom.get(m[1]);
        if (!mt) return json(res, 404, { code: 3001, message: 'Meeting does not exist.' });
        return json(res, 200, { participants: mt.participants.map((x) => ({ name: x.name, user_email: x.email || '', join_time: x.joined_at, leave_time: x.left_at, duration: x.seconds })), next_page_token: '' });
      }
      return json(res, 404, { code: 404, message: `mock zoom: no route ${req.method} ${q}` });
    }

    // ---------------- Google ----------------
    const g = CREDS.google_meet;
    if (p === '/google/auth') { // simulated consent: straight back to the app with a code
      state.google.challenge = url.searchParams.get('code_challenge');
      const back = new URL(url.searchParams.get('redirect_uri'));
      if (url.searchParams.get('client_id') !== g.client_id) back.searchParams.set('error', 'invalid_client');
      else back.searchParams.set('code', 'good-google-code');
      back.searchParams.set('state', url.searchParams.get('state') || '');
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (p === '/google/token') {
      const fm = new URLSearchParams(body.toString());
      if (fm.get('client_id') !== g.client_id || fm.get('client_secret') !== g.client_secret) return json(res, 401, { error: 'invalid_client' });
      if (fm.get('grant_type') === 'authorization_code') {
        const ch = crypto.createHash('sha256').update(fm.get('code_verifier') || '').digest('base64url');
        if (fm.get('code') !== 'good-google-code' || ch !== state.google.challenge) return json(res, 400, { error: 'invalid_grant' });
        state.tokens.google_meet += 1;
        const idt = `x.${Buffer.from(JSON.stringify({ email: 'classes@school.example' })).toString('base64url')}.sig`;
        return json(res, 200, { access_token: `ya29.meet-${state.tokens.google_meet}`, refresh_token: state.google.refresh, expires_in: 3600, id_token: idt, scope: 'calendar.events' });
      }
      if (fm.get('grant_type') === 'refresh_token' && fm.get('refresh_token') === state.google.refresh) {
        state.tokens.google_meet += 1;
        return json(res, 200, { access_token: `ya29.meet-${state.tokens.google_meet}`, expires_in: 3600 });
      }
      return json(res, 400, { error: 'invalid_grant' });
    }
    if (p === '/google/revoke') { state.google.revoked.push(new URLSearchParams(body.toString()).get('token')); return json(res, 200, {}); }
    if (p.startsWith('/google/')) {
      if (!bearer(req, 'ya29.meet-')) return json(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
      if ((m = /^\/google\/calendar\/v3\/calendars\/primary\/events(?:\/([^/]+))?$/.exec(p))) {
        const id = m[1] && decodeURIComponent(m[1]);
        if (!id && req.method === 'GET') return json(res, 200, { items: [] });
        if (!id && req.method === 'POST') {
          const b = JSON.parse(body.toString() || '{}');
          if (state.google_meet.has(b.id)) return json(res, 409, { error: { code: 409, message: 'The requested identifier already exists.' } });
          const code = `abc-${String(seq += 1).slice(-4)}-xyz`;
          const ev = { id: b.id, summary: b.summary, start: b.start, end: b.end, deleted: false, status: 'confirmed', hangoutLink: `https://meet.google.com/${code}`,
            conferenceData: { conferenceId: code, entryPoints: [{ entryPointType: 'video', uri: `https://meet.google.com/${code}` }] }, recordings: [], participants: [] };
          state.google_meet.set(b.id, ev);
          return json(res, 200, ev);
        }
        const ev = state.google_meet.get(id);
        if (!ev || ev.deleted) return json(res, ev ? 410 : 404, { error: { code: 404, message: 'Not Found' } });
        if (req.method === 'GET') return json(res, 200, ev);
        if (req.method === 'PATCH') { Object.assign(ev, JSON.parse(body.toString() || '{}')); return json(res, 200, ev); }
        if (req.method === 'DELETE') { ev.deleted = true; ev.status = 'deleted'; return end(res, 204); }
      }
      if (p === '/google/meet/v2/conferenceRecords') {
        const code = /meeting_code\s*=\s*"([^"]+)"/.exec(url.searchParams.get('filter') || '')?.[1];
        const ev = [...state.google_meet.values()].find((e) => e.conferenceData.conferenceId === code);
        if (!ev || (!ev.recordings.length && !ev.participants.length)) return json(res, 200, {});
        return json(res, 200, { conferenceRecords: [{ name: `conferenceRecords/rec-${code}`, startTime: ev.start?.dateTime }] });
      }
      if ((m = /^\/google\/meet\/v2\/conferenceRecords\/rec-([^/]+)\/(recordings|participants)$/.exec(p))) {
        const ev = [...state.google_meet.values()].find((e) => e.conferenceData.conferenceId === m[1]);
        if (m[2] === 'recordings') return json(res, 200, { recordings: (ev?.recordings || []).map((r) => ({ name: `x/${r.id}`, state: 'FILE_GENERATED', driveDestination: { file: r.id } })) });
        return json(res, 200, { participants: (ev?.participants || []).map((x) => ({ signedinUser: { displayName: x.name }, earliestStartTime: x.joined_at, latestEndTime: x.left_at })) });
      }
      if ((m = /^\/google\/drive\/v3\/files\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(m[1]);
        state.downloads.push({ provider: 'google_meet', ref: id, range: req.headers.range || null });
        const r = [...state.google_meet.values()].flatMap((e) => e.recordings).find((x) => x.id === id);
        return r ? sendFile(req, res, r.bytes) : json(res, 404, { error: { code: 404, message: 'File not found' } });
      }
      return json(res, 404, { error: { code: 404, message: `mock google: no route ${p}` } });
    }

    // ---------------- Microsoft ----------------
    const t = CREDS.teams;
    if (p === `/ms/login/${t.tenant_id}/oauth2/v2.0/token`) {
      const fm = new URLSearchParams(body.toString());
      if (fm.get('client_id') !== t.client_id || fm.get('client_secret') !== t.client_secret || fm.get('grant_type') !== 'client_credentials') {
        return json(res, 401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' });
      }
      state.tokens.teams += 1;
      return json(res, 200, { access_token: `eyJ.teams-${state.tokens.teams}`, expires_in: 3599, token_type: 'Bearer' });
    }
    if (p.startsWith('/ms/login/')) return json(res, 400, { error: 'invalid_request', error_description: 'AADSTS90002: Tenant not found.' });
    if (p.startsWith('/ms/graph/v1.0/')) {
      if (!bearer(req, 'eyJ.teams-')) return json(res, 401, { error: { code: 'InvalidAuthenticationToken', message: 'Access token is empty.' } });
      const q = p.slice('/ms/graph/v1.0'.length);
      const orgOk = (o) => decodeURIComponent(o) === t.organizer;
      if ((m = /^\/users\/([^/]+)\/onlineMeetings$/.exec(q))) {
        if (!orgOk(m[1])) return json(res, 404, { error: { code: 'NotFound', message: 'User not found' } });
        return json(res, 200, { value: [] });
      }
      if ((m = /^\/users\/([^/]+)\/onlineMeetings\/createOrGet$/.exec(q))) {
        if (!orgOk(m[1])) return json(res, 404, { error: { code: 'NotFound', message: 'User not found' } });
        const b = JSON.parse(body.toString() || '{}');
        let mt = [...state.teams.values()].find((x) => x.externalId === b.externalId);
        if (!mt) {
          const id = `MSo1N2Y5ZGFjYy${seq += 1}`;
          mt = { id, externalId: b.externalId, subject: b.subject, startDateTime: b.startDateTime, endDateTime: b.endDateTime, deleted: false,
            joinWebUrl: `https://teams.microsoft.com/l/meetup-join/mock-${id}`, recordings: [], participants: [] };
          state.teams.set(id, mt);
        }
        return json(res, 201, { id: mt.id, joinWebUrl: mt.joinWebUrl, subject: mt.subject });
      }
      if ((m = /^\/users\/([^/]+)\/onlineMeetings\/([^/]+)(\/.*)?$/.exec(q))) {
        const mt = state.teams.get(decodeURIComponent(m[2]));
        if (!mt || mt.deleted) return json(res, 404, { error: { code: 'NotFound', message: 'Meeting not found' } });
        const rest = m[3] || '';
        if (!rest && req.method === 'PATCH') { Object.assign(mt, JSON.parse(body.toString() || '{}')); return json(res, 200, mt); }
        if (!rest && req.method === 'DELETE') { mt.deleted = true; mt.status = 'deleted'; return end(res, 204); }
        if (rest === '/recordings') return json(res, 200, { value: mt.recordings.map((r) => ({ id: r.id, createdDateTime: mt.startDateTime, endDateTime: mt.endDateTime })) });
        const rc = /^\/recordings\/([^/]+)\/content$/.exec(rest);
        if (rc) {
          const r = mt.recordings.find((x) => x.id === decodeURIComponent(rc[1]));
          state.downloads.push({ provider: 'teams', ref: rc[1], range: req.headers.range || null });
          return r ? sendFile(req, res, r.bytes) : json(res, 404, { error: { code: 'NotFound', message: 'no content' } });
        }
        if (rest === '/attendanceReports') return json(res, 200, { value: mt.participants.length ? [{ id: 'rep1' }] : [] });
        if (rest === '/attendanceReports/rep1/attendanceRecords') {
          return json(res, 200, { value: mt.participants.map((x) => ({ emailAddress: x.email || null, identity: { displayName: x.name }, totalAttendanceInSeconds: x.seconds,
            attendanceIntervals: [{ joinDateTime: x.joined_at, leaveDateTime: x.left_at }] })) });
        }
      }
      return json(res, 404, { error: { code: 'NotFound', message: `mock graph: no route ${req.method} ${q}` } });
    }
    return json(res, 404, { error: 'unknown mock route' });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;

  const meeting = (provider, id) => state[provider].get(String(id));
  return {
    base,
    creds: CREDS,
    state,
    env: {
      ZOOM_API_BASE: `${base}/zoom/v2`, ZOOM_OAUTH_BASE: `${base}/zoom`,
      GOOGLE_OAUTH_AUTH_URL: `${base}/google/auth`, GOOGLE_OAUTH_TOKEN_URL: `${base}/google/token`, GOOGLE_OAUTH_REVOKE_URL: `${base}/google/revoke`,
      GOOGLE_CALENDAR_BASE: `${base}/google/calendar/v3`, GOOGLE_DRIVE_BASE: `${base}/google/drive/v3`, GOOGLE_MEET_BASE: `${base}/google/meet/v2`,
      GRAPH_BASE: `${base}/ms/graph/v1.0`, MS_LOGIN_BASE: `${base}/ms/login`,
      INTEGRATIONS_RETRY_BASE_MS: '50', INTEGRATIONS_POLL_BASE_MS: '200', INTEGRATIONS_SWEEP_MS: '300', INTEGRATIONS_IMPORT_DELAY_MIN: '0',
    },
    meeting,
    /** Make a cloud recording available for a provider meeting (bytes default: a real 4-s WebM clip). */
    addRecording(provider, externalId, { bytes = video, id } = {}) {
      const mt = meeting(provider, externalId);
      if (!mt) throw new Error(`mock: no ${provider} meeting ${externalId}`);
      const r = { id: id || `${provider}-file-${seq += 1}`, bytes };
      mt.recordings.push(r);
      return r;
    },
    /** participants: [{name, email?, joined_at, left_at, seconds}] */
    setParticipants(provider, externalId, list) {
      const mt = meeting(provider, externalId);
      if (!mt) throw new Error(`mock: no ${provider} meeting ${externalId}`);
      mt.participants = list;
    },
    /** Next `count` requests of the provider (optionally matching /regex/ on "METHOD /path") answer `status`. */
    failNext(provider, status, { count = 1, match = null, body } = {}) { state.fail.push({ provider, status, count, match, body }); },
    close() { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); },
  };
}
