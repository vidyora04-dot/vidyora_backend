import * as service from './live.service.js';
import { ok } from '../../utils/response.js';
import { meetingProvider, mediaSettings, updateMediaSettings } from '../../utils/appSettings.js';
import { audit } from '../../utils/audit.js';
import { roomSnapshot } from './live.ws.js';
import { findClass } from '../classes/classes.service.js';
import { ApiError } from '../../utils/ApiError.js';

export const chat = (req, res) => ok(res, service.chatFor(req.user, req.valid.params.id, req.valid.query));

export const participation = (req, res) => {
  const data = service.participationFor(req.user, req.valid.params.id);
  return ok(res, { ...data, room: roomSnapshot(data.class_id) });
};

export const config = (req, res) => ok(res, {
  meeting_provider: meetingProvider(),
  ice_servers: service.iceServers(),
  ws_path: '/api/v1/live/ws',
  max_message_bytes: 64 * 1024,
  chat_max_chars: service.CHAT_MAX,
});

/** GET /live/classes/:id → what the live page needs before connecting (access-checked, no meeting links). */
export function classInfo(req, res) {
  const adm = service.admission(req.user, req.valid.params.id);
  if (!adm.ok) {
    if (adm.code === 'NOT_FOUND') throw ApiError.notFound('Class');
    if (adm.code === 'FORBIDDEN' || adm.code === 'KICKED') throw ApiError.forbidden(adm.message);
    // Outside the window / ended: still describe the class to people who belong to it.
  }
  const c = adm.ok ? adm.class : findClass(req.valid.params.id);
  return ok(res, {
    id: c.id, title: c.title, starts_at: c.starts_at, ends_at: c.ends_at, duration_min: c.duration_min, status: c.status,
    batch_name: c.batch_name, course_title: c.course_title, subject_name: c.subject_name, teacher_name: c.teacher_name,
    can_join: adm.ok, reason: adm.ok ? null : adm.message, role: adm.ok ? adm.role : null,
  });
}

export const getMediaSettings = (req, res) => ok(res, mediaSettings());

export function putMediaSettings(req, res) {
  const { settings, changed } = updateMediaSettings(req.body);
  audit(req, 'settings.update', 'settings', null, { changed });
  return ok(res, settings);
}
