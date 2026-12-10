// §39 Safe Markdown → HTML for lesson text. The source is HTML-escaped FIRST; only a fixed subset of patterns is then
// turned into fixed tags. The only attribute ever produced is the href of http(s) links (+ fixed rel/target).
// No raw HTML, images, javascript:/data: URLs or inline styles can survive.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"'`]/g, (c) => ESC[c]);

const MAX_SOURCE = 50_000;

/** Inline markup on an already-escaped line. */
function inline(escaped) {
  // Split out `code` spans first (escaped backtick = &#96;) so markup inside stays literal.
  return escaped.split(/(&#96;(?:(?!&#96;)[^\n])+&#96;)/g).map((part) => {
    if (/^&#96;(?:(?!&#96;)[^\n])+&#96;$/.test(part)) return `<code>${part.slice(5, -5)}</code>`;
    // [text](https://url) — the URL was escaped too, so quotes/angle brackets cannot break out of the attribute.
    // Links are swapped for placeholders so emphasis rules never touch the href.
    const links = [];
    let s = part.replace(/\[([^\]\n]{1,300})\]\((https?:\/\/[^\s()]{1,2000})\)/gi, (m, label, url) => {
      links.push([label, url]);
      return `\u0000${links.length - 1}\u0000`;
    });
    const emphasis = (t) => t
      .replace(/\*\*([^*\n](?:[^*\n]|\*(?!\*))*?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s](?:[^*\n]*?[^*\s])?)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_([^_\s](?:[^_\n]*?[^_\s])?)_(?!\w)/g, '$1<em>$2</em>');
    s = emphasis(s);
    s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => {
      const [label, url] = links[Number(i)];
      return `<a href="${url}" rel="noopener noreferrer nofollow" target="_blank">${emphasis(label)}</a>`;
    });
    return s;
  }).join('');
}

/** Markdown subset → safe HTML string. */
export function renderMarkdown(src) {
  const text = String(src ?? '').slice(0, MAX_SOURCE).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const lines = text.split('\n');
  const out = [];
  let para = [];
  let list = null; // { type, items }
  let quote = [];

  const flushPara = () => { if (para.length) out.push(`<p>${para.map((l) => inline(escapeHtml(l))).join('<br>')}</p>`); para = []; };
  const flushList = () => {
    if (list) out.push(`<${list.type}>${list.items.map((i) => `<li>${inline(escapeHtml(i))}</li>`).join('')}</${list.type}>`);
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote><p>${quote.map((l) => inline(escapeHtml(l))).join('<br>')}</p></blockquote>`);
    quote = [];
  };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flushAll();
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { code.push(lines[i]); i += 1; }
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flushAll(); continue; }
    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flushAll();
      const level = Math.min(5, h[1].length + 2); // # → h3 … (the page owns h1/h2)
      out.push(`<h${level}>${inline(escapeHtml(h[2]))}</h${level}>`);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flushAll(); out.push('<hr>'); continue; }
    const q = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (q) { flushPara(); flushList(); quote.push(q[1]); continue; }
    if (quote.length) flushQuote();
    const ul = /^\s*[-*+•]\s+(.*)$/.exec(line);
    const ol = /^\s*\d{1,3}[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const type = ul ? 'ul' : 'ol';
      if (list && list.type !== type) flushList();
      if (!list) list = { type, items: [] };
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (list) flushList();
    para.push(line);
  }
  flushAll();
  return out.join('\n');
}
