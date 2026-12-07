import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Configure a throwaway data dir and app credentials before the daemon modules load.
const dir = mkdtempSync(join(tmpdir(), 'vcf-gh-'));
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pemPath = join(dir, 'key.pem');
writeFileSync(pemPath, privateKey.export({ type: 'pkcs1', format: 'pem' }));
const SECRET = 'test-webhook-secret';
Object.assign(process.env, {
  VCF_DATA_DIR: dir,
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY_PATH: pemPath,
  GITHUB_WEBHOOK_SECRET: SECRET,
});

const { makeStore, openDb } = await import('./db.ts');
const { appJwt, applyGithubEvent, ciState, verifyGithubSignature } = await import('./github.ts');
const { publicApp } = await import('./server.ts');
const { createWorkflow } = await import('./workflow.ts');

const sign = (body: string) => 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');

function freshApp() {
  const store = makeStore(openDb(':memory:'));
  const app = publicApp(store, createWorkflow(store, { holdSeconds: 1 }), {
    fetchDetail: async (pr) => {
      if (pr.number === 13) throw new Error('GitHub 404');
      return { body: 'Why this change', files: [{ filename: 'a.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n a\n+b' }], filesTruncated: false, reviews: [], reviewComments: [], comments: [], fetchedAt: 'now' };
    },
    fetchChecks: async () => [{ kind: 'run' as const, name: 'test', status: 'completed', conclusion: 'success', url: 'https://ci/1' }],
    merger: {
      merge: async (repo, number, sha, via) =>
        sha === 'abcdef1' ? { ok: true, method: 'squash', sha, branchDeleted: true } : { ok: false, reason: `refused ${repo}#${number} via ${via}` },
    },
  });
  return { store, app };
}

const prPayload = (sha: string, extra: Record<string, unknown> = {}) => ({
  action: 'opened',
  repository: { full_name: 'me/repo' },
  installation: { id: 77 },
  pull_request: {
    number: 5,
    title: 'Add thing',
    state: 'open',
    draft: false,
    merged: false,
    html_url: 'https://github.com/me/repo/pull/5',
    head: { ref: 'feature', sha },
    base: { ref: 'main' },
    user: { login: 'me' },
    ...extra,
  },
});

const post = (app: ReturnType<typeof freshApp>['app'], event: string, body: unknown, opts: { sig?: string; delivery?: string } = {}) => {
  const raw = JSON.stringify(body);
  return app.request('/github/webhook', {
    method: 'POST',
    body: raw,
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': opts.delivery ?? crypto.randomUUID(),
      'x-hub-signature-256': opts.sig ?? sign(raw),
    },
  });
};

const settle = () => new Promise((r) => setImmediate(r));

test('GitHub signature: accepts the right HMAC, rejects others', () => {
  const body = '{"a":1}';
  assert.equal(verifyGithubSignature(body, sign(body), SECRET), true);
  assert.equal(verifyGithubSignature(body + ' ', sign(body), SECRET), false);
  assert.equal(verifyGithubSignature(body, 'sha256=00', SECRET), false);
  assert.equal(verifyGithubSignature(body, undefined, SECRET), false);
  assert.equal(verifyGithubSignature(body, sign(body), ''), false);
});

test('app JWT is RS256 and verifies with the public key', () => {
  const jwt = appJwt('12345', privateKey.export({ type: 'pkcs1', format: 'pem' }) as string, 1_000_000);
  const [h, b, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(b, 'base64url').toString()), { iat: 999_940, exp: 1_000_540, iss: '12345' });
  const ok = createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(s, 'base64url'));
  assert.equal(ok, true);
});

test('webhook rejects a bad signature', async () => {
  const { app, store } = freshApp();
  const res = await post(app, 'pull_request', prPayload('aaa'), { sig: 'sha256=' + '0'.repeat(64) });
  assert.equal(res.status, 401);
  await settle();
  assert.equal(store.listPrs('all').length, 0);
});

test('webhook stores PRs and keeps our own columns on update', async () => {
  const { app, store } = freshApp();
  assert.equal((await post(app, 'pull_request', prPayload('aaa'))).status, 202);
  await settle();
  store.updatePr('me/repo', 5, { session_id: 'sess-1', alerted_sha: 'aaa' });
  await post(app, 'pull_request', { ...prPayload('bbb', { title: 'Renamed' }), action: 'synchronize' });
  await settle();
  const pr = store.getPr('me/repo', 5)!;
  assert.equal(pr.head_sha, 'bbb');
  assert.equal(pr.title, 'Renamed');
  assert.equal(pr.installation_id, 77);
  assert.equal(pr.session_id, 'sess-1');
  assert.equal(pr.alerted_sha, 'aaa');
});

test('webhook drops redeliveries of the same delivery ID', async () => {
  const { app, store } = freshApp();
  await post(app, 'pull_request', prPayload('aaa'), { delivery: 'd-1' });
  await settle();
  store.updatePr('me/repo', 5, { slack_ts: 'x' });
  const again = await post(app, 'pull_request', { ...prPayload('zzz'), action: 'synchronize' }, { delivery: 'd-1' });
  assert.deepEqual(await again.json(), { ok: true, duplicate: true });
  await settle();
  assert.equal(store.getPr('me/repo', 5)!.head_sha, 'aaa');
});

test('ping is answered', async () => {
  const { app } = freshApp();
  const res = await post(app, 'ping', { zen: 'hi' });
  assert.equal(res.status, 200);
});

test('check runs, suites and statuses are stored per commit', async () => {
  const { app, store } = freshApp();
  const repository = { full_name: 'me/repo' };
  await post(app, 'check_run', { action: 'created', repository, check_run: { name: 'test', head_sha: 'aaa', status: 'in_progress', conclusion: null } });
  await post(app, 'check_suite', { action: 'completed', repository, check_suite: { head_sha: 'aaa', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } } });
  await post(app, 'status', { repository, sha: 'aaa', context: 'ci/vercel', state: 'pending' });
  await settle();
  assert.equal(ciState(store.checksFor('me/repo', 'aaa')), 'pending');

  await post(app, 'check_run', { action: 'completed', repository, check_run: { name: 'test', head_sha: 'aaa', status: 'completed', conclusion: 'success' } });
  await post(app, 'status', { repository, sha: 'aaa', context: 'ci/vercel', state: 'success' });
  await settle();
  const checks = store.checksFor('me/repo', 'aaa');
  assert.equal(checks.length, 3);
  assert.equal(ciState(checks), 'passed');
});

test('ciState', () => {
  const run = (status: string, conclusion: string | null) => ({ kind: 'run' as const, status, conclusion });
  assert.equal(ciState([]), 'none');
  assert.equal(ciState([{ kind: 'suite', status: 'queued', conclusion: null }]), 'none');
  assert.equal(ciState([run('completed', 'success'), run('completed', 'skipped'), run('completed', 'neutral')]), 'passed');
  assert.equal(ciState([run('completed', 'success'), run('queued', null)]), 'pending');
  assert.equal(ciState([run('completed', 'failure'), run('queued', null)]), 'failed');
  assert.equal(ciState([{ kind: 'status', status: 'completed', conclusion: 'error' }]), 'failed');
});

test('applyGithubEvent ignores events without a repository', () => {
  const store = makeStore(openDb(':memory:'));
  assert.match(applyGithubEvent(store, 'pull_request', {}), /ignored/);
});

test('PUT /api/prs moves a PR to another workflow or detaches it', async () => {
  const { app, store } = freshApp();
  await post(app, 'pull_request', prPayload('aaa'));
  await settle();
  store.insertSession({ id: 's9', cwd: '/x', repo: 'me/repo', branch: 'x', title: 'Nine', color: 3, status: 'waiting', transcript_path: null, permission_mode: null });
  const put = (body: unknown) => app.request('/api/prs/me/repo/5', { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

  const moved = await put({ sessionId: 's9' });
  assert.equal(moved.status, 200);
  const view = (await moved.json()) as { session: { id: string; colorInfo: { name: string } } };
  assert.equal(view.session.id, 's9');
  assert.equal(view.session.colorInfo.name, 'purple');
  const page = (await (await app.request('/api/sessions/s9')).json()) as { prs: { number: number }[] };
  assert.deepEqual(page.prs.map((p) => p.number), [5]);

  assert.equal((await put({ sessionId: null })).status, 200);
  assert.equal(store.getPr('me/repo', 5)!.session_id, null);
  assert.equal(store.getPr('me/repo', 5)!.link_manual, 1);

  assert.equal((await put({ sessionId: 'nope' })).status, 404);
  assert.equal((await put({})).status, 400);
  assert.equal((await app.request('/api/prs/me/repo/99', { method: 'PUT', body: '{"sessionId":null}' })).status, 404);
});

test('GET /api/prs/:owner/:name/:number returns the PR with files and fresh checks', async () => {
  const { app } = freshApp();
  await post(app, 'pull_request', prPayload('aaa'));
  await settle();
  const res = await app.request('/api/prs/me/repo/5');
  assert.equal(res.status, 200);
  const j = (await res.json()) as { pr: { ci: string; checks: { url: string }[] }; detail: { body: string; files: unknown[] }; error: null };
  assert.equal(j.detail.body, 'Why this change');
  assert.equal(j.detail.files.length, 1);
  assert.equal(j.pr.ci, 'passed');
  assert.equal(j.pr.checks[0].url, 'https://ci/1');
  assert.equal((await app.request('/api/prs/me/repo/6')).status, 404);
});

test('the PR page still loads, with an error, when GitHub cannot be read', async () => {
  const { app } = freshApp();
  await post(app, 'pull_request', { ...prPayload('aaa'), pull_request: { ...prPayload('aaa').pull_request, number: 13 } });
  await settle();
  const j = (await (await app.request('/api/prs/me/repo/13')).json()) as { detail: null; error: string };
  assert.equal(j.detail, null);
  assert.match(j.error, /404/);
});

test('POST /api/prs/:owner/:name/:number/merge returns the result or the reason', async () => {
  const { app } = freshApp();
  const merge = (body: unknown) =>
    app.request('/api/prs/me/repo/5/merge', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const ok = await merge({ sha: 'abcdef1' });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { method: string }).method, 'squash');
  const no = await merge({ sha: 'bbbbbbb' });
  assert.equal(no.status, 409);
  assert.deepEqual(await no.json(), { error: 'refused me/repo#5 via web app' });
  assert.equal((await merge({})).status, 400);
});

test('GET /api/cards/:identifier has the card, its PRs (by name or Linear branch) and whose it is', async () => {
  const { store, app } = freshApp();
  store.setMeta('linear_viewer_id', 'u-me');
  store.replaceLinearStates('t1', 'VCF', [
    { id: 's-ready', name: 'Ready', type: 'unstarted', position: 1 },
    { id: 's-prog', name: 'In Progress', type: 'started', position: 2 },
  ]);
  const card = (identifier: string, assignee: string | null, branch: string | null) =>
    store.upsertCard({
      id: `c-${identifier}`, identifier, team_id: 't1', team_key: 'VCF', title: `Card ${identifier}`, description: 'Line 1\nLine 2',
      url: `https://linear.app/x/issue/${identifier}`, state_id: 's-prog', state_name: 'In Progress', state_type: 'started',
      assignee_id: assignee, assignee_name: assignee, labels: '["bug"]', branch_name: branch, priority: 2,
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    });
  card('VCF-12', 'u-me', 'me/vcf-12-cards');
  card('VCF-1', 'u-pat', null);
  const pr = (number: number, title: string, head_ref: string) =>
    store.upsertPr({ repo: 'me/repo', number, title, head_ref, head_sha: 'abc', base_ref: 'main', author: 'me', state: 'open', draft: 0, merged: 0, url: 'u', installation_id: 1, additions: 1, deletions: 1, changed_files: 1 });
  pr(1, 'VCF-12: card page', 'feature');
  pr(2, 'Unrelated', 'me/vcf-12-cards');
  pr(3, 'VCF-120 is another card', 'x');

  const j = (await (await app.request('/api/cards/vcf-12')).json()) as {
    card: { identifier: string; mine: boolean; state_position: number; labels: string[]; attention: unknown[] };
    prs: { number: number }[];
  };
  assert.equal(j.card.identifier, 'VCF-12');
  assert.equal(j.card.mine, true);
  assert.equal(j.card.state_position, 2);
  assert.deepEqual(j.card.labels, ['bug']);
  assert.deepEqual(j.prs.map((p) => p.number).sort(), [1, 2]);

  const list = (await (await app.request('/api/cards')).json()) as { identifier: string; mine: boolean }[];
  assert.deepEqual(Object.fromEntries(list.map((c) => [c.identifier, c.mine])), { 'VCF-12': true, 'VCF-1': false });
  assert.equal((await app.request('/api/cards/VCF-999')).status, 404);
});
