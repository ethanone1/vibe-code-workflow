import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePatch } from './diff.ts';

test('numbers lines from hunk headers', () => {
  const lines = parsePatch('@@ -10,3 +10,4 @@ function x() {\n a\n-b\n+B\n+C\n c');
  assert.deepEqual(
    lines.map((l) => (l.kind === 'hunk' || l.kind === 'note' ? l.kind : `${l.kind}:${l.oldNo ?? '-'}:${l.newNo ?? '-'}:${l.text}`)),
    ['hunk', 'ctx:10:10:a', 'del:11:-:b', 'add:-:11:B', 'add:-:12:C', 'ctx:12:13:c'],
  );
});

test('handles several hunks, "no newline" notes and single-line hunk headers', () => {
  const lines = parsePatch('@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n@@ -40,2 +40,2 @@\n x\n y\n');
  assert.deepEqual(lines.map((l) => l.kind), ['hunk', 'del', 'add', 'note', 'hunk', 'ctx', 'ctx']);
  const last = lines[lines.length - 1];
  assert.ok(last.kind === 'ctx' && last.newNo === 41);
});

test('keeps text that starts with diff markers inside the line', () => {
  const [, line] = parsePatch('@@ -1,1 +1,1 @@\n+++counter');
  assert.ok(line.kind === 'add' && line.text === '++counter');
});
