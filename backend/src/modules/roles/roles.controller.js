import * as service from './roles.service.js';
import { ok } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';

export const listRoles = (req, res) => ok(res, service.listRoles());
export const listPermissions = (req, res) => ok(res, service.listPermissions());

export function setPermissions(req, res) {
  const { role, added, removed } = service.setPermissions(req.valid.params.id, req.body.permissions);
  audit(req, 'role.permissions.update', 'role', role.id, { role: role.key, added, removed });
  return ok(res, role);
}
