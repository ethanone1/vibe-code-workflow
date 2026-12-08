/**
 * A small Markdown renderer for card descriptions, comments and PR text (Linear and GitHub
 * flavored). Every piece of source text is HTML-escaped before it is placed, so the result never
 * carries markup from the source: only the tags made here, and links limited to http(s) and mailto.
 *
 * Covers: headings, paragraphs (a single newline is a line break), nested bullet and numbered
 * lists, task boxes, code blocks, block quotes, tables, rules, Linear's collapsible sections
 * (`+++ Title` … `+++`, or `>>>`), and inline code, bold, italic, strikethrough and links.
 */

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const indentOf = (line: string) => line.match(/^ */)![0].length;
const isBlank = (line: string) => line.trim() === '';

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const SECTION = /^(\+\+\+|>>>)\s+(.+)$/;
const QUOTE = /^ {0,3}>(?!>>)/;
const ITEM = /^( *)([*+-]|(\d{1,9})[.)])(\s+|$)/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Turns tabs into spaces so indentation can be counted. */
const untab = (line: string) => line.replace(/^\t+/, (t) => '    '.repeat(t.length));

export function renderMarkdown(src: string | null | undefined): string {
  if (!src) return '';
  return blocks(src.replace(/\r\n?/g, '\n').split('\n').map(untab));
}

function startsBlock(line: string, next: string | undefined) {
  return (
    FENCE.test(line) || HEADING.test(line) || RULE.test(line) || SECTION.test(line) || QUOTE.test(line) ||
    ITEM.test(line) || (line.includes('|') && next !== undefined && TABLE_RULE.test(next))
  );
}

function blocks(lines: string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    const fence = line.match(FENCE);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }

    const section = line.match(SECTION);
    if (section) {
      const body: string[] = [];
      for (i++; i < lines.length && lines[i].trim() !== section[1]; i++) body.push(lines[i]);
      i++;
      const title = section[2].replace(/^#{1,6}\s+/, '');
      out.push(`<details><summary>${inline(title)}</summary>${blocks(body)}</details>`);
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const level = Math.min(6, heading[1].length + 2);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push('<hr>'); i++; continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && (QUOTE.test(lines[i]) || (!isBlank(lines[i]) && !startsBlock(lines[i], lines[i + 1]))); i++) {
        body.push(lines[i].replace(/^ {0,3}> ?/, ''));
      }
      out.push(`<blockquote>${blocks(body)}</blockquote>`);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && !isBlank(lines[i]); i++) rows.push(cells(lines[i]));
      out.push(
        `<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>` +
          rows.map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('') +
          '</tbody></table></div>',
      );
      continue;
    }

    if (ITEM.test(line)) { i = list(lines, i, out); continue; }

    const para: string[] = [];
    for (; i < lines.length && !isBlank(lines[i]) && (para.length === 0 || !startsBlock(lines[i], lines[i + 1])); i++) para.push(lines[i].trim());
    out.push(`<p>${para.map(inline).join('<br>')}</p>`);
  }
  return out.join('');
}

/** One list from line `start`; pushes its HTML and returns the line after it. */
function list(lines: string[], start: number, out: string[]): number {
  const first = lines[start].match(ITEM)!;
  const ordered = first[3] !== undefined;
  const items: string[] = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(ITEM);
    if (!m || (m[3] !== undefined) !== ordered) break;
    const indent = m[1].length;
    if (indent > indentOf(lines[start]) + 3) break;
    const content = indent + m[2].length + Math.max(1, Math.min(m[4].length, 4));
    const body = [lines[i].slice(m[0].length)];
    let loose = false;
    for (i++; i < lines.length; i++) {
      const l = lines[i];
      if (isBlank(l)) {
        // A blank line stays in the item only if what follows is indented into it.
        let j = i;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (j < lines.length && indentOf(lines[j]) >= content) { body.push(''); loose = true; continue; }
        break;
      }
      if (indentOf(l) >= content) { body.push(l.slice(content)); continue; }
      if (ITEM.test(l) || startsBlock(l, lines[i + 1])) break;
      body.push(l.trim()); // A wrapped line of the item's text.
    }
    let html = blocks(body);
    if (!loose) html = html.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
    html = html.replace(/^\[( |x|X)\]\s/, (_, x) => `<input type="checkbox" disabled${x === ' ' ? '' : ' checked'}> `);
    items.push(`<li>${html}</li>`);
    // Skip blank lines between items of the same list.
    let j = i;
    while (j < lines.length && isBlank(lines[j])) j++;
    if (j < lines.length && j > i && ITEM.test(lines[j]) && indentOf(lines[j]) <= indentOf(lines[start]) + 3) i = j;
  }
  const n = ordered ? Number(first[3]) : 1;
  out.push(ordered ? `<ol${n !== 1 ? ` start="${n}"` : ''}>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
  return i;
}

const SAFE_URL = /^(https?:\/\/|mailto:|\/(?!\/))/i;

/** Inline Markdown. Code spans and links are set aside first, so nothing inside them is changed. */
export function inline(text: string): string {
  const kept: string[] = [];
  const keep = (html: string) => `\u0000${kept.push(html) - 1}\u0000`;
  const link = (label: string, url: string) =>
    SAFE_URL.test(url) ? keep(`<a href="${esc(url)}" target="_blank" rel="noopener">${label}</a>`) : label;

  let s = text
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _t, code) => keep(`<code>${esc(code.trim() || code)}</code>`))
    .replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, (_, c) => keep(esc(c)))
    .replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, alt, url) => link(`🖼 ${esc(alt || 'image')}`, url))
    .replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, label, url) => link(emphasis(esc(label)), url))
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, (_, url) => link(esc(url), url))
    .replace(/https?:\/\/[^\s<>"'\u0000]+/g, (url) => {
      // Punctuation that ends a sentence isn't part of the link; a ")" is when it closes a "(" in it.
      let u = url;
      const count = (c: string) => u.split(c).length - 1;
      while (/[.,;:!?\])]$/.test(u) && !(u.endsWith(')') && count('(') >= count(')'))) u = u.slice(0, -1);
      return link(esc(u), u) + url.slice(u.length);
    });
  s = emphasis(esc(s));
  return s.replace(/\u0000(\d+)\u0000/g, (_, n) => kept[Number(n)]);
}

/** Bold, italic and strikethrough on already-escaped text. */
function emphasis(s: string) {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*]*?[^\s*])\*(?![*\w])/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_(?=[^\s_])([^_]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
}
