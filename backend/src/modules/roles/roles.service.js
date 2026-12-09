import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { permissionsForRole, invalidatePermissionCache } from '../auth/auth.service.js';

function shape(role) {
  return {
    id: role.id,
    key: role.key,
    name: role.name,
    description: role.description,
    is_system: !!role.is_system,
    user_count: role.user_count,
    permissions: permissionsForRole(role.id, role.key),
    editable: role.key !== 'super_admin',
  };
}

const ROLE_SQL = `SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) AS user_count FROM roles r`;

export const listRoles = () => db.prepare(`${ROLE_SQL} ORDER BY r.id`).all().map(shape);

export const listPermissions = () => db.prepare('SELECT key, module, description FROM permissions ORDER BY id').all().map((p) => ({ ...p }));

export function setPermissions(roleId, keys) {
  const role = db.prepare(`${ROLE_SQL} WHERE r.id = ?`).get(roleId);
  if (!role) throw ApiError.notFound('Role');
  if (role.key === 'super_admin') throw ApiError.forbidden('Super Admin permissions cannot be edited');

  const unique = [...new Set(keys)];
  const known = new Map(db.prepare('SELECT key, id FROM permissions').all().map((p) => [p.key, p.id]));
  const unknown = unique.filter((k) => !known.has(k));
  if (unknown.length) {
    throw ApiError.validation(`Unknown permission(s): ${unknown.join(', ')}`, unknown.map((k) => ({ field: 'permissions', message: `Unknown permission "${k}"` })));
  }

  const before = permissionsForRole(role.id, role.key);
  transaction(() => {
    db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(role.id);
    const ins = db.prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)');
    for (const k of unique) ins.run(role.id, known.get(k));
  });
  invalidatePermissionCache(); // §35 perf cache: edits apply immediately in this instance
  const updated = shape(db.prepare(`${ROLE_SQL} WHERE r.id = ?`).get(roleId));
  const added = updated.permissions.filter((k) => !before.includes(k));
  const removed = before.filter((k) => !updated.permissions.includes(k));
  return { role: updated, added, removed };
}
