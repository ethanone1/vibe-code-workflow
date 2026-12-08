import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inline, renderMarkdown as md } from './markdown.ts';

test('escapes HTML in the source everywhere', () => {
  const out = md('<script>alert(1)</script>\n\n**<b>x</b>** `<i>` [<img>](https://a.test/?q="x")');
  assert.ok(!/<script|<b>|<i>|<img/.test(out), out);
  assert.match(out, /&lt;script&gt;/);
  assert.match(out, /href="https:\/\/a.test\/\?q=&quot;x&quot;"/);
});

test('only http(s), mailto and same-site links become links', () => {
  assert.equal(inline('[x](javascript:alert(1))'), 'x)');
  assert.match(inline('[x](https://e.test)'), /<a href="https:\/\/e.test" target="_blank" rel="noopener">x<\/a>/);
  assert.match(inline('[card](/cards/M2C-1)'), /href="\/cards\/M2C-1"/);
  assert.doesNotMatch(inline('[x](//evil.test)'), /<a/);
});

test('inline code, bold, italic, strikethrough and bare links', () => {
  assert.equal(inline('**Why:** a `**not bold**` b'), '<strong>Why:</strong> a <code>**not bold**</code> b');
  assert.equal(inline('*one* and _two_ and ~~three~~'), '<em>one</em> and <em>two</em> and <del>three</del>');
  assert.equal(inline('snake_case_name stays'), 'snake_case_name stays');
  assert.match(inline('Run: https://github.com/x/y/runs/1.'), /<a href="https:\/\/github.com\/x\/y\/runs\/1"[^>]*>https:\/\/github.com\/x\/y\/runs\/1<\/a>\.$/);
  assert.match(inline('(see https://e.test/a_(b))'), /href="https:\/\/e.test\/a_\(b\)"/);
});

test('headings, paragraphs and line breaks', () => {
  assert.equal(md('## Goals\n\nline one\nline two'), '<h4>Goals</h4><p>line one<br>line two</p>');
});

test('nested lists, with Linear-style indents and numbers past 9', () => {
  const out = md(' 1. **Read values.** Counts.\n 2. Colours:\n    * **Palette:** a set\n    * Same symbol\n10. **Numeric ranges**');
  assert.equal(
    out,
    '<ol><li><strong>Read values.</strong> Counts.</li><li>Colours:<ul><li><strong>Palette:</strong> a set</li><li>Same symbol</li></ul></li>' +
      '<li><strong>Numeric ranges</strong></li></ol>',
  );
  assert.equal(md('* a\n* b\n\n* c'), '<ul><li>a</li><li>b</li><li>c</li></ul>');
  assert.equal(md('3. three\n4. four'), '<ol start="3"><li>three</li><li>four</li></ol>');
  assert.match(md('- [x] done\n- [ ] todo'), /<li><input type="checkbox" disabled checked> done<\/li><li><input type="checkbox" disabled> todo<\/li>/);
});

test('code blocks keep their text as is', () => {
  assert.equal(md('```json\n{\n  "a": "<b>"\n}\n```\nafter'), '<pre><code>{\n  &quot;a&quot;: &quot;&lt;b&gt;&quot;\n}</code></pre><p>after</p>');
  assert.equal(md('text\n```\nx\n```'), '<p>text</p><pre><code>x</code></pre>');
});

test('tables', () => {
  const out = md('| Claim | Check |\n| -- | -- |\n| 300 values | `tests/a.py` |\n| b |');
  assert.equal(
    out,
    '<div class="table"><table><thead><tr><th>Claim</th><th>Check</th></tr></thead><tbody>' +
      '<tr><td>300 values</td><td><code>tests/a.py</code></td></tr><tr><td>b</td><td></td></tr></tbody></table></div>',
  );
});

test("Linear's collapsible sections, quotes and rules", () => {
  assert.equal(md('+++ Agent notes\n\n* one\n\n+++\n\nafter'), '<details><summary>Agent notes</summary><ul><li>one</li></ul></details><p>after</p>');
  assert.equal(md('>>> ## Notes\nx\n>>>'), '<details><summary>Notes</summary><p>x</p></details>');
  assert.equal(md('> quoted\n> more\n\n---'), '<blockquote><p>quoted<br>more</p></blockquote><hr>');
});

test('empty input', () => {
  assert.equal(md(null), '');
  assert.equal(md(''), '');
});
