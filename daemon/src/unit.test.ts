import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { colorFor } from './colors.ts';
import { parseRepo } from './git.ts';
import { chromeTarget, goPage, safePath } from './go.ts';
import { verifySlackSignature } from './slack.ts';
import { summarizeToolInput } from './workflow.ts';

const IPHONE_SLACK = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Slack/25.0';
const IPHONE_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1';
const ANDROID_WEBVIEW = 'Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36';
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const ORIGIN = 'https://vcf.example.com';

test('safePath keeps same-site paths only', () => {
  assert.equal(safePath('/sessions/abc?x=1'), '/sessions/abc?x=1');
  assert.equal(safePath('https://evil.com/'), '/');
  assert.equal(safePath('//evil.com/x'), '/');
  assert.equal(safePath('/\\evil.com'), '/');
  assert.equal(safePath(''), '/');
  assert.equal(safePath(null), '/');
});

test('iOS outside Chrome hands off to the googlechromes:// scheme', () => {
  const t = chromeTarget(IPHONE_SLACK, ORIGIN, '/approvals/1');
  assert.equal(t.kind, 'chrome');
  assert.equal(t.url, 'googlechromes://vcf.example.com/approvals/1');
});

test('already in Chrome or on desktop: plain redirect', () => {
  assert.equal(chromeTarget(IPHONE_CHROME, ORIGIN, '/x').url, `${ORIGIN}/x`);
  assert.equal(chromeTarget(ANDROID_CHROME, ORIGIN, '/x').url, `${ORIGIN}/x`);
  assert.equal(chromeTarget(DESKTOP, ORIGIN, '/x').url, `${ORIGIN}/x`);
});

test('Android WebView uses a Chrome intent with a fallback', () => {
  const t = chromeTarget(ANDROID_WEBVIEW, ORIGIN, '/x?y=1');
  assert.match(t.url, /^intent:\/\/vcf\.example\.com\/x\?y=1#Intent;scheme=https;package=com\.android\.chrome;/);
  assert.match(t.url, /S\.browser_fallback_url=https%3A%2F%2Fvcf\.example\.com%2Fx%3Fy%3D1;end$/);
});

test('go page never embeds an off-site target', () => {
  const html = goPage(DESKTOP, ORIGIN, 'https://evil.com/');
  assert.ok(!html.includes('evil.com'));
  assert.ok(html.includes(`"${ORIGIN}/"`));
});

test('Slack signature verification', () => {
  const secret = 'shh';
  const ts = '1700000000';
  const body = 'payload=%7B%7D';
  const sig = 'v0=' + createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
  assert.equal(verifySlackSignature(body, ts, sig, secret, 1700000010), true);
  assert.equal(verifySlackSignature(body + 'x', ts, sig, secret, 1700000010), false, 'tampered body');
  assert.equal(verifySlackSignature(body, ts, sig, secret, 1700000000 + 600), false, 'replayed too late');
  assert.equal(verifySlackSignature(body, ts, sig, '', 1700000010), false, 'no secret configured');
  assert.equal(verifySlackSignature(body, undefined, sig, secret), false);
});

test('tool input summaries', () => {
  assert.equal(summarizeToolInput('Bash', { command: 'npm test' }), 'npm test');
  assert.equal(summarizeToolInput('Edit', { file_path: 'a/b.ts', old_string: 'x' }), 'a/b.ts');
  assert.match(summarizeToolInput('mcp__x__y', { a: 1 }), /"a": 1/);
});

test('repo parsing and colors', () => {
  assert.equal(parseRepo('https://github.com/ethanone1/vibe-code-workflow.git'), 'ethanone1/vibe-code-workflow');
  assert.equal(parseRepo('git@github.com:ethanone1/vibe-code-workflow.git'), 'ethanone1/vibe-code-workflow');
  assert.equal(parseRepo(null), null);
  assert.equal(colorFor(0).name, colorFor(8).name);
  assert.ok(colorFor(-1).hex);
});
