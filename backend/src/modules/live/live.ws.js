// VIDYORA Live signaling server (§22): WebSocket at /api/v1/live/ws?class_id=<id> on the same HTTP server.
//
// Upgrade checks (HTTP 403/401 before the handshake): Origin must be this server's own origin, vid_token cookie must
// be a valid session of an active user (re-uses the REST `authenticate` middleware, so suspension / session revocation
// rules are identical). Room checks happen after the handshake so the browser can read the reason: the server sends
// {type:'error', code, message} and closes with a 44xx code.
import { WebSocketServer } from 'ws';
import { authenticate } from '../../middleware/authenticate.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { config } from '../../config/env.js';
import { audit } from '../../utils/audit.js';
import * as live from './live.service.js';
import * as classes from '../classes/classes.service.js';
import { findClass } from '../classes/classes.service.js';
import { db } from '../../db/connection.js';

export const WS_PATH = '/api/v1/live/ws';
export const MAX_MESSAGE_BYTES = 64 * 1024;
const WB_HISTORY_BYTES = 2 * 1024 * 1024;
const WB_HISTORY_OPS = 5000;
/** Load caps (env-tunable): sockets per process, concurrent rooms, and per-socket unsent bytes before a slow consumer is dropped. */
export const limits = () => ({
  maxSockets: Number(process.env.LIVE_MAX_SOCKETS) || 2000,
  maxRooms: Number(process.env.LIVE_MAX_ROOMS) || 500,
  maxBuffered: Number(process.env.LIVE_MAX_BUFFERED_BYTES) || 4 * 1024 * 1024,
});

export const CLOSE = {
  ROOM_CLOSED: 4000, REPLACED: 4001, ROOM_FULL: 4008, FORBIDDEN: 4403, NOT_FOUND: 4404, CONFLICT: 4409,
  LOCKED: 4423, RATE_LIMITED: 4429, BAD_REQUEST: 4400,
};

/** roomId (class id) → Room */
const rooms = new Map();
/** Every signaling server of this process (normally one) — for liveStats(). */
const servers = new Set();

/** §34 metrics: open signaling sockets, rooms and joined peers in THIS process (counts only, no ids). */
export function liveStats() {
  let sockets = 0;
  for (const w of servers) sockets += w.clients.size;
  let peers = 0;
  for (const r of rooms.values()) peers += r.peers.size;
  return { sockets, rooms: rooms.size, peers };
}

class Bucket {
  constructor(capacity, perSec) { this.capacity = capacity; this.tokens = capacity; this.perSec = perSec; this.at = Date.now(); }
  take(n = 1) {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.at) / 1000) * this.perSec);
    this.at = now;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

function getRoom(c) {
  let room = rooms.get(c.id);
  if (!room) {
    room = { classId: c.id, peers: new Map(), locked: false, recording: false, wbStudents: false, wb: [], wbBytes: 0 };
    rooms.set(c.id, room);
  }
  return room;
}

const peerView = (p) => ({ user_id: p.user.id, name: p.user.name, role: p.role, hand: p.hand, media: p.media });

function roomState(room) {
  let c = null;
  try { c = findClass(room.classId); } catch { /* deleted */ }
  return {
    class_id: room.classId,
    title: c?.title ?? null,
    status: c?.status ?? 'completed',
    starts_at: c?.starts_at ?? null,
    ends_at: c?.ends_at ?? null,
    locked: room.locked,
    recording: room.recording,
    wb_students_allowed: room.wbStudents,
    host_present: [...room.peers.values()].some((p) => p.role === 'host'),
  };
}

/**
 * Backpressure: a socket whose unsent buffer exceeds the cap (slow / stalled consumer) is terminated instead of
 * buffering without bound; its close handler then cleans up the room like a normal leave.
 */
function sendRaw(ws, data) {
  if (ws.readyState !== 1) return false;
  if (ws.bufferedAmount > limits().maxBuffered) { ws.terminate(); return false; }
  ws.send(data);
  return true;
}

const send = (ws, msg) => sendRaw(ws, JSON.stringify(msg));

function broadcast(room, msg, exceptUserId) {
  const s = JSON.stringify(msg);
  for (const p of [...room.peers.values()]) if (p.user.id !== exceptUserId) sendRaw(p.ws, s);
}

function reject(ws, code, closeCode, message) {
  send(ws, { type: 'error', code, message, fatal: true });
  ws.close(closeCode, String(code).slice(0, 100));
}

// ---------- origin & auth on upgrade ----------
function allowedOrigins(req) {
  const list = new Set();
  const host = req.headers.host;
  if (host) {
    list.add(`http://${host}`.toLowerCase());
    list.add(`https://${host}`.toLowerCase());
    if (config.isProd && !req.socket.encrypted) list.delete(`http://${host}`.toLowerCase()); // behind TLS proxy in prod
  }
  for (const v of [...(config.allowedOrigins || []), ...String(process.env.PUBLIC_ORIGIN || '').split(',')]) {
    if (v && v.trim()) list.add(v.trim().replace(/\/+$/, '').toLowerCase());
  }
  return list;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || out[k] !== undefined) continue;
    let v = part.slice(i + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

/** Runs the REST authenticate middleware against the upgrade request. Resolves to the user or null. */
function authenticateUpgrade(req) {
  return new Promise((resolve) => {
    const fakeReq = { headers: req.headers, cookies: parseCookies(req.headers.cookie), ip: req.socket.remoteAddress, method: 'GET', originalUrl: req.url, url: req.url, get: (h) => req.headers[String(h).toLowerCase()] };
    const fakeRes = { clearCookie() { return this; }, cookie() { return this; }, setHeader() {}, set() { return this; }, locals: {} };
    try {
      authenticate(fakeReq, fakeRes, (err) => resolve(err ? null : fakeReq.user || null));
    } catch {
      resolve(null);
    }
  });
}

function httpReject(socket, status, text) {
  if (!socket.writable) return socket.destroy();
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  return socket.destroy();
}

// ---------- message handling ----------
const isBool = (v) => typeof v === 'boolean';
const isId = (v) => Number.isInteger(v) && v > 0;

function handleMessage(room, peer, raw, isBinary) {
  if (room.peers.get(peer.user.id) !== peer) return undefined; // replaced / leaving socket: ignore late frames
  if (isBinary) return send(peer.ws, { type: 'error', code: 'BAD_REQUEST', message: 'Binary frames are not accepted' });
  if (!peer.bucket.take()) {
    peer.strikes += 1;
    if (peer.strikes > 50) return peer.ws.close(CLOSE.RATE_LIMITED, 'RATE_LIMITED');
    return send(peer.ws, { type: 'error', code: 'RATE_LIMITED', message: 'Too many messages; slow down' });
  }
  let msg;
  try { msg = JSON.parse(raw.toString('utf8')); } catch { return send(peer.ws, { type: 'error', code: 'BAD_REQUEST', message: 'Messages must be JSON' }); }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return send(peer.ws, { type: 'error', code: 'BAD_REQUEST', message: 'Missing type' });

  const isMod = peer.role === 'host' || peer.role === 'observer';
  const hostOnly = () => {
    if (!isMod) { send(peer.ws, { type: 'error', code: 'FORBIDDEN', message: 'Only the host can do that' }); return false; }
    return true;
  };
  const bad = (m) => send(peer.ws, { type: 'error', code: 'BAD_REQUEST', message: m });

  switch (msg.type) {
    case 'ping': return send(peer.ws, { type: 'pong', t: Date.now() });

    case 'signal': {
      if (!isId(msg.to) || msg.data === undefined || msg.data === null || typeof msg.data !== 'object') return bad('signal needs {to:user_id, data:{...}}');
      const target = room.peers.get(msg.to);
      if (!target || msg.to === peer.user.id) return send(peer.ws, { type: 'error', code: 'PEER_NOT_FOUND', message: 'That participant is not in this room' });
      if (peer.role === 'student' && target.role === 'student' && roomState(room).status !== 'live') {
        return send(peer.ws, { type: 'error', code: 'NOT_LIVE', message: 'The class has not started yet' });
      }
      return send(target.ws, { type: 'signal', from: peer.user.id, data: msg.data });
    }

    case 'chat': {
      if (!peer.chatBucket.take()) return send(peer.ws, { type: 'error', code: 'RATE_LIMITED', message: 'You are sending messages too quickly' });
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!text) return bad('Message is empty');
      if (text.length > live.CHAT_MAX) return bad(`Message is too long (max ${live.CHAT_MAX} characters)`);
      const saved = live.saveChat(room.classId, peer.user.id, text);
      const out = { type: 'chat', id: saved.id, user_id: peer.user.id, name: peer.user.name, role: peer.role, text, created_at: saved.created_at };
      return broadcast(room, out);
    }

    case 'hand': {
      if (!isBool(msg.raised)) return bad('hand needs {raised:boolean}');
      peer.hand = msg.raised;
      return broadcast(room, { type: 'hand', user_id: peer.user.id, raised: peer.hand });
    }

    case 'media_state': {
      const m = { audio: !!msg.audio, video: !!msg.video, screen: !!msg.screen };
      peer.media = m;
      return broadcast(room, { type: 'media_state', user_id: peer.user.id, ...m }, peer.user.id);
    }

    case 'wb': {
      if (!msg.op || typeof msg.op !== 'object') return bad('wb needs {op:{...}}');
      if (!isMod && !room.wbStudents) return send(peer.ws, { type: 'error', code: 'FORBIDDEN', message: 'The host has not enabled the whiteboard for students' });
      const op = msg.op;
      if (op.kind === 'clear') {
        if (!isMod) return send(peer.ws, { type: 'error', code: 'FORBIDDEN', message: 'Only the host can clear the whiteboard' });
        room.wb = []; room.wbBytes = 0;
      } else {
        const size = Buffer.byteLength(JSON.stringify(op));
        room.wb.push(op); room.wbBytes += size;
        while ((room.wbBytes > WB_HISTORY_BYTES || room.wb.length > WB_HISTORY_OPS) && room.wb.length) {
          room.wbBytes -= Buffer.byteLength(JSON.stringify(room.wb.shift()));
        }
      }
      return broadcast(room, { type: 'wb', user_id: peer.user.id, op }, peer.user.id);
    }

    case 'wb_allow': {
      if (!hostOnly()) return undefined;
      if (!isBool(msg.allowed)) return bad('wb_allow needs {allowed:boolean}');
      room.wbStudents = msg.allowed;
      return broadcast(room, { type: 'room_state', room_state: roomState(room) });
    }

    case 'mute': {
      if (!hostOnly()) return undefined;
      const target = room.peers.get(msg.user_id);
      if (!target) return send(peer.ws, { type: 'error', code: 'PEER_NOT_FOUND', message: 'That participant is not in this room' });
      return broadcast(room, { type: 'mute', user_id: target.user.id, by: peer.user.id });
    }

    case 'mute_all': {
      if (!hostOnly()) return undefined;
      return broadcast(room, { type: 'mute_all', by: peer.user.id }, peer.user.id);
    }

    case 'kick': {
      if (!hostOnly()) return undefined;
      const target = room.peers.get(msg.user_id);
      if (!target) return send(peer.ws, { type: 'error', code: 'PEER_NOT_FOUND', message: 'That participant is not in this room' });
      if (target.role !== 'student') return send(peer.ws, { type: 'error', code: 'FORBIDDEN', message: 'Only students can be removed' });
      live.ban(room.classId, target.user.id, peer.user.id);
      audit({ ip: null, user: peer.user }, 'live.kick', 'class', room.classId, { user_id: target.user.id });
      target.leaveReason = 'kicked';
      send(target.ws, { type: 'kicked', by: peer.user.id, message: 'You were removed from this class by the host' });
      return target.ws.close(CLOSE.FORBIDDEN, 'KICKED');
    }

    case 'lock': {
      if (!hostOnly()) return undefined;
      if (!isBool(msg.locked)) return bad('lock needs {locked:boolean}');
      room.locked = msg.locked;
      return broadcast(room, { type: 'room_state', room_state: roomState(room) });
    }

    case 'start_class': {
      if (!hostOnly()) return undefined;
      try {
        classes.start(peer.user, room.classId);
        audit({ ip: null, user: peer.user }, 'class.start', 'class', room.classId, { via: 'live' });
      } catch (err) {
        return send(peer.ws, { type: 'error', code: err.code || 'CONFLICT', message: err.message });
      }
      return broadcast(room, { type: 'room_state', room_state: roomState(room) });
    }

    case 'end_class': {
      if (!hostOnly()) return undefined;
      try {
        classes.end(peer.user, room.classId);
        audit({ ip: null, user: peer.user }, 'class.end', 'class', room.classId, { via: 'live' });
      } catch (err) {
        return send(peer.ws, { type: 'error', code: err.code || 'CONFLICT', message: err.message });
      }
      broadcast(room, { type: 'class_ended', by: peer.user.id, room_state: roomState(room) });
      for (const p of room.peers.values()) { p.leaveReason = 'ended'; p.ws.close(CLOSE.ROOM_CLOSED, 'CLASS_ENDED'); }
      return undefined;
    }

    case 'recording': {
      if (!hostOnly()) return undefined;
      if (msg.state !== 'started' && msg.state !== 'stopped') return bad("recording needs {state:'started'|'stopped'}");
      if (msg.state === 'started' && !hasPermission(peer.user, 'recordings.record')) return send(peer.ws, { type: 'error', code: 'FORBIDDEN', message: 'You do not have permission to record' });
      room.recording = msg.state === 'started';
      return broadcast(room, { type: 'recording', state: msg.state, by: peer.user.id, room_state: roomState(room) });
    }

    default:
      return bad(`Unknown message type "${String(msg.type).slice(0, 40)}"`);
  }
}

function join(ws, user, classId) {
  const adm = live.admission(user, classId);
  if (!adm.ok) return reject(ws, adm.code, adm.close, adm.message);
  const c = adm.class;
  if (!rooms.has(c.id) && rooms.size >= limits().maxRooms) return reject(ws, 'SERVER_BUSY', 1013, 'Too many live classes right now; try again shortly');
  const room = getRoom(c);

  // Capacity / lock are checked BEFORE replacing an existing window: someone already admitted may reconnect
  // (second tab, network blip) even into a locked room, and a refused join never kicks the working window.
  const old = room.peers.get(user.id);
  const others = [...room.peers.values()].filter((p) => p.user.id !== user.id);
  const refuse = (code, close, message) => { if (!room.peers.size) rooms.delete(room.classId); return reject(ws, code, close, message); };
  if (adm.role === 'student') {
    if (room.locked && !old) return refuse('ROOM_LOCKED', CLOSE.LOCKED, 'The host has locked this room');
    if (others.filter((p) => p.role === 'student').length >= live.batchCapacity(c.batch_id)) return refuse('ROOM_FULL', CLOSE.ROOM_FULL, 'This class room is full');
  } else if (others.filter((p) => p.role !== 'student').length >= live.MAX_STAFF) {
    return refuse('ROOM_FULL', CLOSE.ROOM_FULL, 'Too many staff members in this room');
  }

  // A second tab of the same user replaces the first one.
  if (old) { old.leaveReason = 'replaced'; old.replaced = true; send(old.ws, { type: 'error', code: 'REPLACED', message: 'You joined from another window', fatal: true }); old.ws.close(CLOSE.REPLACED, 'REPLACED'); room.peers.delete(user.id); live.participationEnd(old.participationId); broadcast(room, { type: 'peer_left', user_id: user.id, reason: 'replaced' }); }
  const peers = [...room.peers.values()];

  const peer = {
    ws, user: { id: user.id, name: user.name, role: user.role, permissions: user.permissions, isSuperAdmin: user.isSuperAdmin },
    tokenVersion: user.tokenVersion ?? 0,
    sessionId: user.sessionId ?? null, // §35.4: revoked sessions are dropped by revalidatePeers
    role: adm.role, hand: false, media: { audio: false, video: false, screen: false },
    bucket: new Bucket(200, 60), chatBucket: new Bucket(5, 0.5), strikes: 0, leaveReason: 'left',
  };
  room.peers.set(user.id, peer);
  // Handlers first, so a failure below still leaves through the normal close path (no ghost peers).
  ws.on('message', (raw, isBinary) => {
    try { handleMessage(room, peer, raw, isBinary); } catch (err) {
      console.error('[live] message handler error:', err.message);
      send(ws, { type: 'error', code: 'INTERNAL_ERROR', message: 'Something went wrong' });
    }
  });
  ws.on('close', () => {
    try {
      if (peer.replaced) return;
      if (room.peers.get(user.id) === peer) room.peers.delete(user.id);
      if (peer.participationId) live.participationEnd(peer.participationId);
      broadcast(room, { type: 'peer_left', user_id: user.id, reason: peer.leaveReason });
    } catch (err) {
      console.error('[live] leave bookkeeping failed:', err.message); // event handler: never throw (would crash the process)
    } finally {
      if (!room.peers.size && rooms.get(room.classId) === room) rooms.delete(room.classId);
    }
  });

  peer.participationId = live.participationStart(c.id, user.id);
  if (adm.role === 'student') {
    try { live.markAttendanceFromLive(c, user.id); } catch (err) { console.error('[live] attendance mark failed:', err.message); }
  }

  send(ws, {
    type: 'welcome',
    self: { user_id: user.id, name: user.name, role: adm.role },
    peers: peers.map(peerView),
    room_state: roomState(room),
    ice_servers: live.iceServers(),
    chat_history: live.recentChat(c.id),
    wb_history: room.wb,
  });
  broadcast(room, { type: 'peer_joined', peer: peerView(peer) }, user.id);
  return undefined;
}

/** Attach the signaling WebSocket server to an http.Server. Idempotent per server. */
export function attachLiveSignaling(server) {
  if (server.__vidyoraLive) return server.__vidyoraLive;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });

  server.on('upgrade', async (req, socket, head) => {
    // A client resetting the TCP connection while we authenticate must not become an unhandled 'error' (crash).
    const onSocketError = () => socket.destroy();
    socket.on('error', onSocketError);
    try {
      await handleUpgrade(req, socket, head, onSocketError);
    } catch (err) {
      console.error('[live] upgrade failed:', err.message);
      httpReject(socket, 500, 'Internal Server Error');
    }
  });

  async function handleUpgrade(req, socket, head, onSocketError) {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return httpReject(socket, 400, 'Bad Request'); }
    if (url.pathname !== WS_PATH) return httpReject(socket, 404, 'Not Found');
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!origin || !allowedOrigins(req).has(origin)) return httpReject(socket, 403, 'Forbidden origin');
    const classId = Number(url.searchParams.get('class_id'));
    if (!Number.isInteger(classId) || classId <= 0) return httpReject(socket, 400, 'class_id is required');
    if (wss.clients.size >= limits().maxSockets) return httpReject(socket, 503, 'Server busy');
    const user = await authenticateUpgrade(req);
    if (!user) return httpReject(socket, 401, 'Unauthenticated');
    if (socket.destroyed) return undefined;
    wss.handleUpgrade(req, socket, head, (ws) => {
      socket.removeListener('error', onSocketError);
      ws.on('error', () => {});
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      try {
        join(ws, user, classId);
      } catch (err) {
        console.error('[live] join failed:', err.message);
        reject(ws, 'INTERNAL_ERROR', 1011, 'Could not join the room; please retry');
      }
    });
    return undefined;
  }

  // Keep-alive (drop dead sockets) + close rooms whose class was ended/cancelled through the REST API.
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* closed */ }
    }
    try { sweepRooms(); } catch (err) { console.error('[live] sweep failed:', err.message); }
  }, Number(process.env.LIVE_SWEEP_MS) || 30_000);
  timer.unref();

  servers.add(wss);
  server.on('close', () => {
    servers.delete(wss);
    clearInterval(timer);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });
  server.__vidyoraLive = wss;
  return wss;
}

/** Test/ops helper: live room snapshot (no PII beyond names). */
export const roomSnapshot = (classId) => {
  const r = rooms.get(Number(classId));
  return r ? { peers: [...r.peers.values()].map(peerView), locked: r.locked, recording: r.recording } : null;
};

/** Close rooms whose class is no longer joinable (ended/cancelled/deleted elsewhere); drop revoked sessions. */
export function sweepRooms() {
  for (const classId of [...rooms.keys()]) {
    let status = 'completed';
    try { status = findClass(classId).status; } catch { /* deleted */ }
    if (status === 'completed' || status === 'cancelled') closeRoom(classId);
    else revalidatePeers(classId);
  }
}

/**
 * Sessions are checked at upgrade only, so every sweep re-validates the people in a room with one query:
 * deleted / suspended / anonymized accounts and bumped token_version (logout-all, password or role change) are closed
 * with 4001 (SESSION_ENDED); students no longer actively enrolled in the batch with 4403.
 */
export function revalidatePeers(classId) {
  const room = rooms.get(Number(classId));
  if (!room || !room.peers.size) return 0;
  const ids = [...room.peers.keys()];
  const rows = new Map(db.prepare(`
    SELECT u.id, u.status, u.token_version,
           EXISTS (SELECT 1 FROM enrollments e JOIN live_classes lc ON lc.batch_id = e.batch_id
                   WHERE lc.id = ? AND e.student_id = u.id AND e.status = 'active') AS enrolled
    FROM users u WHERE u.id IN (${ids.map(() => '?').join(', ')})`).all(room.classId, ...ids).map((r) => [r.id, r]));
  // §35.4: the peer's own session must still be live (revoked from Profile → Security or by an admin, or expired).
  const sids = [...room.peers.values()].map((p) => p.sessionId).filter(Number.isInteger);
  const liveSids = new Set(sids.length ? db.prepare(`SELECT id FROM sessions WHERE id IN (${sids.map(() => '?').join(', ')})
    AND revoked_at IS NULL AND expires_at > ?`).all(...sids, new Date().toISOString()).map((r) => r.id) : []);
  let dropped = 0;
  for (const p of [...room.peers.values()]) {
    const u = rows.get(p.user.id);
    let why = null;
    if (!u || u.status !== 'active' || (u.token_version ?? 0) !== p.tokenVersion || !liveSids.has(p.sessionId)) why = ['SESSION_ENDED', 4001, 'Your session has ended. Please log in again.'];
    else if (p.role === 'student' && !u.enrolled) why = ['FORBIDDEN', CLOSE.FORBIDDEN, 'You are no longer enrolled in this batch'];
    if (!why) continue;
    p.leaveReason = 'left';
    send(p.ws, { type: 'error', code: why[0], message: why[2], fatal: true });
    p.ws.close(why[1], why[0]);
    dropped += 1;
  }
  return dropped;
}

/** Close a room (class ended elsewhere). */
export function closeRoom(classId, reason = 'CLASS_ENDED') {
  const r = rooms.get(Number(classId));
  if (!r) return;
  broadcast(r, { type: 'class_ended', room_state: roomState(r) });
  for (const p of r.peers.values()) { p.leaveReason = 'ended'; p.ws.close(CLOSE.ROOM_CLOSED, reason); }
}
