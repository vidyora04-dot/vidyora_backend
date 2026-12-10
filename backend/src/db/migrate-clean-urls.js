// §37 clean URLs: portal links stored in the database before the switch (notification links, a class's recording
// player link) are rewritten to the clean form (/portal/student/tests.html → /portal/student/tests,
// /portal/admin/index.html → /portal/admin/). The legacy spellings would still work (301), but rewriting keeps
// equality checks such as "clear recording_url when it is this recording's player" correct. Idempotent.
import { db } from './connection.js';

/** /portal/…/x.html[?…|#…] → /portal/…/x ; /portal/…/index.html → /portal/…/ . Anything else unchanged. */
export function cleanPortalLink(link) {
  if (typeof link !== 'string' || !link.startsWith('/portal/')) return link;
  const m = link.match(/^(\/portal\/[A-Za-z0-9/_-]*)\.html(?=[?#]|$)/);
  if (!m) return link;
  const clean = m[1].endsWith('/index') ? m[1].slice(0, -'index'.length) : m[1];
  return clean + link.slice(m[0].length);
}

export function migrateCleanUrls() {
  const fix = (table, col) => {
    const rows = db.prepare(`SELECT id, ${col} AS v FROM ${table} WHERE ${col} LIKE '/portal/%.html%'`).all();
    const upd = db.prepare(`UPDATE ${table} SET ${col} = ? WHERE id = ?`);
    for (const r of rows) {
      const v = cleanPortalLink(r.v);
      if (v !== r.v) upd.run(v, r.id);
    }
  };
  fix('notifications', 'link');
  fix('live_classes', 'recording_url');
}
