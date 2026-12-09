/** Highest page served: keeps OFFSET a safe SQLite integer (a huge ?page= used to fail with a 500). */
export const MAX_PAGE = 1_000_000;

/** Parse ?page=&limit=&search= (limit max 100, page clamped to 1..MAX_PAGE). */
export function getPagination(query = {}) {
  let page = Number.parseInt(query.page, 10);
  let limit = Number.parseInt(query.limit, 10);
  if (!Number.isFinite(page) || page < 1) page = 1;
  if (page > MAX_PAGE) page = MAX_PAGE;
  if (!Number.isFinite(limit) || limit < 1) limit = 20;
  if (limit > 100) limit = 100;
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  return { page, limit, offset: (page - 1) * limit, search };
}

export const pageMeta = ({ page, limit }, total) => ({ page, limit, total });

/** Escape % and _ for LIKE ... ESCAPE '\'. */
export const likeTerm = (s) => `%${String(s).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
