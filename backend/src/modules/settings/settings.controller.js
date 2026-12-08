import * as service from './settings.service.js';
import { ok } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';

export const publicSettings = (req, res) => ok(res, service.getAll());
export const get = (req, res) => ok(res, service.getAll(true));

export function update(req, res) {
  const { settings, changed } = service.update(req.body);
  audit(req, 'settings.update', 'settings', null, { changed });
  return ok(res, settings);
}
