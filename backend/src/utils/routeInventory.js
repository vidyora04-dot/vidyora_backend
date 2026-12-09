// Route inventory (§34): walks the mounted Express router at runtime and lists every API route as
// { method, path } with OpenAPI-style params (/batches/{id}). Used by test/openapi.test.js and docs tooling:
//   node --disable-warning=ExperimentalWarning src/utils/routeInventory.js   (prints the list; needs JWT_SECRET)
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Express path ('/batches/:id', '/x/*rest') → OpenAPI path ('/batches/{id}'). */
export const toOpenApiPath = (p) => p.replace(/:(\w+)/g, '{$1}').replace(/\*(\w+)/g, '{$1}');

/** Collect routes of an Express 5 Router (all VIDYORA module routers are mounted without a path prefix). */
export function listRoutes(router, prefix = '/api/v1') {
  const out = [];
  const walk = (stack) => {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          for (const [m, on] of Object.entries(layer.route.methods)) {
            if (on && m !== '_all') out.push({ method: m.toUpperCase(), path: prefix + toOpenApiPath(p) });
          }
        }
      } else if (layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack);
      }
    }
  };
  walk(router.stack);
  const seen = new Set();
  return out.filter((r) => {
    const k = `${r.method} ${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { default: api } = await import('../routes.js');
  for (const r of listRoutes(api)) console.log(`${r.method.padEnd(6)} ${r.path}`);
  process.exit(0);
}
