import * as service from './audit.service.js';
import { ok } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const facets = (req, res) => ok(res, service.facets());
