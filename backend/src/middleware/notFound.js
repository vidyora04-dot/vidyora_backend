import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/env.js';
import { fail } from '../utils/response.js';

export const apiNotFound = (req, res) => fail(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);

/** Unknown page → website/404.html if present, else plain 404. */
export function pageNotFound(req, res) {
  const file = path.join(config.paths.website, '404.html');
  if ((req.method === 'GET' || req.method === 'HEAD') && fs.existsSync(file)) {
    return res.status(404).sendFile(file);
  }
  return res.status(404).type('text/plain').send('404 — Page not found');
}
