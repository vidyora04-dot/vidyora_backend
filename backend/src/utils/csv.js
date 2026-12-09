// CSV for Excel: UTF-8 with BOM, CRLF, RFC 4180 quoting, formula-injection safe.

/** Text cells starting with = + - @ (or tab / CR, which Excel also strips) are prefixed with ' so they never run as
 *  formulas. Real numbers (e.g. a negative test score) are data, not text, and are written unchanged (QA §31). */
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const toCsv = (header, rows) => `\uFEFF${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

export function sendCsv(res, filename, header, rows) {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`);
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(toCsv(header, rows));
}
