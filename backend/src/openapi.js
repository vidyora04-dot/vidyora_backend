// §34 GET /api/v1/openapi.yaml — serves docs/openapi.yaml read-only. Outside production always; in production only
// with DOCS_PUBLIC=1 (otherwise 404 NOT_FOUND, indistinguishable from an unknown route).
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, BACKEND_ROOT } from './config/env.js';
import { fail } from './utils/response.js';

const candidates = [path.join(PROJECT_ROOT, 'docs', 'openapi.yaml'), path.join(BACKEND_ROOT, 'docs', 'openapi.yaml')];
export const openapiPath = () => candidates.find((p) => fs.existsSync(p));

export const docsEnabled = () => process.env.NODE_ENV !== 'production' || process.env.DOCS_PUBLIC === '1';

export function openapiHandler(req, res) {
  const file = docsEnabled() && openapiPath();
  if (!file) return fail(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);
  res.set('Cache-Control', 'no-cache');
  res.set('X-Content-Type-Options', 'nosniff');
  return res.type('application/yaml; charset=utf-8').sendFile(file);
}
