import { db } from '../db/connection.js';

const insert = () => db.prepare(
  'INSERT INTO audit_logs (user_id, action, entity, entity_id, meta, ip) VALUES (?, ?, ?, ?, ?, ?)',
);

/** Write an audit record. Never throws (auditing must not break the request). */
export function audit(req, action, entity = null, entityId = null, meta = null, userId) {
  try {
    insert().run(
      userId ?? req?.user?.id ?? null,
      action,
      entity,
      entityId == null ? null : Number(entityId),
      meta == null ? null : JSON.stringify(meta),
      req?.ip ?? null,
    );
  } catch (err) {
    console.error('[audit] failed to write log:', err.message);
  }
}
