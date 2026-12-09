// §34 short-TTL in-process cache for the public, user-independent GET endpoints (/api/v1/public/*: catalogue, settings,
// teachers, free sessions, videos). These are the website's hottest reads and identical for every visitor.
//  - TTL PUBLIC_CACHE_TTL_MS (default 30 000; 0 disables), at most 200 entries (oldest evicted), bodies ≤ 256 KB.
//  - Any successful state-changing API request in this process (except NO_INVALIDATE below) clears the cache, so admins see their edits at once;
//    other instances converge within the TTL.
//  - Responses carry Cache-Control: public, max-age=60 (+ express' ETag → 304 on revalidation) instead of no-store.
const TTL = Number(process.env.PUBLIC_CACHE_TTL_MS ?? (process.env.NODE_ENV === 'test' ? 0 : 30_000)); // tests: opt-in
const MAX_ENTRIES = 200;
const MAX_BYTES = 256 * 1024;
const cache = new Map(); // key → { body, expires }
export const publicCacheStats = { hits: 0, misses: 0 };

const isPublicGet = (req) => (req.method === 'GET' || req.method === 'HEAD') && /^\/api\/v1\/public\//.test(req.originalUrl);

export function clearPublicCache() { cache.clear(); }

// §34.x review: high-frequency writes that can never change public data (exam answers, notification reads, AI chat,
// recording chunks, login/logout, live) do NOT clear the cache — under load they cleared it many times per second and
// the hit rate fell to ~0. Every other successful write still clears it (conservative: unknown writes invalidate).
const NO_INVALIDATE = /^\/api\/v1\/(student\/(tests|doubts|assignments)\/|notifications|ai\/|recordings\/\d+\/chunks|auth\/(login|logout)$|live\/)/;

export function publicCache(req, res, next) {
  // Invalidate on a successful write (registered before the route runs; fires when the response is done).
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (!NO_INVALIDATE.test(String(req.originalUrl || '').split('?')[0])) {
      res.on('finish', () => { if (res.statusCode < 400) cache.clear(); });
    }
    return next();
  }
  if (!isPublicGet(req)) return next();
  res.set('Cache-Control', 'public, max-age=60');
  if (TTL <= 0) return next();

  const key = req.originalUrl;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) {
    publicCacheStats.hits += 1;
    res.set('X-Cache', 'HIT');
    return res.status(200).type('application/json').send(hit.body);
  }
  if (hit) cache.delete(key);
  publicCacheStats.misses += 1;
  const json = res.json.bind(res);
  res.json = (obj) => {
    if (res.statusCode === 200) {
      const body = JSON.stringify(obj);
      if (body.length <= MAX_BYTES) {
        if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
        cache.set(key, { body, expires: Date.now() + TTL });
      }
      res.set('X-Cache', 'MISS');
      return res.type('application/json').send(body);
    }
    return json(obj);
  };
  return next();
}
