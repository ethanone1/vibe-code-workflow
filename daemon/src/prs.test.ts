import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.VCF_DATA_DIR = mkdtempSync(join(tmpdir(), 'vcf-pr-'));

const { makeStore, openDb } = await import('./db.ts');
const { createPrAlerts } = await import('./prs.ts');

type Check = { kind: 'run' | 'status' | 'suite'; name: string; status: string; conclusion: string | null; url: string | null };

function setup(opts: { noCiWaitSeconds?: number; checks?: Check[] | null; authors?: string[] } = {}) {
  const store = makeStore(openDb(':memory:'));
  let clock = Date.now();
  let checks: Check[] | null = 'checks' in opts ? (opts.checks ?? null) : [];
  const log: { op: 'post' | 'thread' | 'update'; ts: string; text: string }[] = [];
  let n = 0;
  const alerts = createPrAlerts({
    store,
    postInSession: async (_s, msg) => {
      const ts = `t${++n}`;
      log.push({ op: 'thread', ts, text: msg.text });
      return ts;
    },
    post: async (msg) => {
      const ts = `t${++n}`;
      log.push({ op: 'post', ts, text: msg.text });
      return ts;
    },
    update: async (ts, msg) => void log.push({ op: 'update', ts, text: msg.text }),
    fetchChecks: async () => checks,
    noCiWaitSeconds: opts.noCiWaitSeconds ?? 180,
    debounceMs: 0,
    authors: opts.authors,
    now: () => clock,
  });
  const pr = (sha: string, extra: Partial<{ state: 'open' | 'closed'; draft: number; merged: number; head_ref: string }> = {}) =>
    store.upsertPr({
      repo: 'Org/repo',
      number: 7,
      title: 'Add thing',
      head_ref: extra.head_ref ?? 'feature',
      head_sha: sha,
      base_ref: 'main',
      author: 'me',
      state: extra.state ?? 'open',
      draft: extra.draft ?? 0,
      merged: extra.merged ?? 0,
      url: 'https://github.com/Org/repo/pull/7',
      installation_id: 1,
      additions: 10,
      deletions: 2,
      changed_files: 3,
    });
  const run = (status: string, conclusion: string | null, name = 'test'): Check => ({ kind: 'run', name, status, conclusion, url: null });
  return {
    store,
    alerts,
    log,
    pr,
    run,
    setChecks: (c: Check[] | null) => void (checks = c),
    tick: (ms: number) => void (clock += ms),
    evaluate: () => alerts.evaluate('Org/repo', 7),
  };
}

test('never alerts while CI is running, then exactly one alert per commit', async () => {
  const t = setup({ checks: [] });
  t.pr('aaa');
  t.setChecks([t.run('in_progress', null), t.run('completed', 'success', 'lint')]);
  await t.evaluate();
  assert.equal(t.log.length, 0);

  t.setChecks([t.run('completed', 'success'), t.run('completed', 'success', 'lint')]);
  await t.evaluate();
  await t.evaluate();
  assert.equal(t.log.length, 1);
  assert.equal(t.log[0].op, 'post');
  assert.match(t.log[0].text, /PR ready: Add thing \(Org\/repo#7\)/);
  assert.equal(t.store.getPr('Org/repo', 7)!.alerted_sha, 'aaa');
});

test('a new push edits the message quietly, then alerts again once CI passes', async () => {
  const t = setup({ checks: [] });
  t.pr('aaa');
  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  assert.equal(t.log.length, 1);

  t.pr('bbb');
  t.setChecks([t.run('queued', null)]);
  await t.evaluate();
  assert.deepEqual(t.log.slice(1).map((l) => [l.op, l.ts]), [['update', 't1']]);
  assert.match(t.log[1].text, /New commits, CI running/);

  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  // Old message retired, then a new alert.
  assert.deepEqual(t.log.slice(2).map((l) => l.op), ['update', 'post']);
  assert.match(t.log[2].text, /Newer commits/);
  assert.match(t.log[3].text, /PR ready/);
  assert.equal(t.store.getPr('Org/repo', 7)!.slack_ts, 't2');
});

test('failing CI edits the existing message instead of posting', async () => {
  const t = setup();
  t.pr('aaa');
  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  t.pr('bbb');
  t.setChecks([t.run('completed', 'failure'), t.run('completed', 'success', 'lint')]);
  await t.evaluate();
  await t.evaluate();
  assert.deepEqual(t.log.map((l) => l.op), ['post', 'update']);
  assert.match(t.log[1].text, /CI failed/);
});

test('failing CI before any alert stays quiet', async () => {
  const t = setup({ checks: [] });
  t.pr('aaa');
  t.setChecks([t.run('completed', 'failure')]);
  await t.evaluate();
  assert.equal(t.log.length, 0);
});

test('merging or closing marks the message done', async () => {
  const t = setup();
  t.pr('aaa');
  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  t.pr('aaa', { state: 'closed', merged: 1 });
  await t.evaluate();
  assert.equal(t.log[1].op, 'update');
  assert.match(t.log[1].text, /Merged/);
});

test('drafts never alert', async () => {
  const t = setup();
  t.pr('aaa', { draft: 1 });
  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  assert.equal(t.log.length, 0);
});

test('a commit with no CI alerts after the wait', async () => {
  const t = setup({ checks: [], noCiWaitSeconds: 180 });
  t.pr('aaa');
  await t.evaluate();
  assert.equal(t.log.length, 0);
  t.tick(181_000);
  await t.evaluate();
  assert.equal(t.log.length, 1);
  assert.match(t.log[0].text, /PR ready/);
});

test('statuses count: a pending commit status holds the alert', async () => {
  const t = setup();
  t.pr('aaa');
  t.setChecks([t.run('completed', 'success'), { kind: 'status', name: 'ci/vercel', status: 'in_progress', conclusion: null, url: null }]);
  await t.evaluate();
  assert.equal(t.log.length, 0);
});

test('falls back to stored webhook checks when GitHub cannot be read', async () => {
  const t = setup({ checks: null });
  t.pr('aaa');
  t.store.upsertCheck({ repo: 'Org/repo', head_sha: 'aaa', kind: 'run', name: 'test', status: 'completed', conclusion: 'success', url: null });
  await t.evaluate();
  assert.equal(t.log.length, 1);
});

test('posts in the thread of the Claude session on that branch', async () => {
  const t = setup();
  t.store.insertSession({ id: 's1', cwd: '/x', repo: 'org/REPO', branch: 'feature', title: 't', color: 2, status: 'waiting', transcript_path: null, permission_mode: null });
  t.store.recordBranch('s1', 'org/REPO', 'feature');
  t.pr('aaa');
  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  assert.equal(t.log[0].op, 'thread');
  assert.match(t.log[0].text, /^🟢 PR ready/);
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, 's1');
});

test("other people's PRs stay quiet when authors are set, unless on a session's branch", async () => {
  const t = setup({ authors: ['someone-else'] });
  t.pr('aaa');
  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  assert.equal(t.log.length, 0);
  t.store.insertSession({ id: 's1', cwd: '/x', repo: 'Org/repo', branch: 'feature', title: 't', color: 0, status: 'waiting', transcript_path: null, permission_mode: null });
  t.store.recordBranch('s1', 'Org/repo', 'feature');
  t.alerts.onBranchSeen('s1', 'Org/repo', 'feature');
  await t.evaluate();
  assert.equal(t.log.length, 1);
});

const session = (t: ReturnType<typeof setup>, id: string, color = 1) =>
  t.store.insertSession({ id, cwd: '/x', repo: 'Org/repo', branch: 'main', title: id, color, status: 'waiting', transcript_path: null, permission_mode: null });

test('links by branch history, even after the session moved to another branch', async () => {
  const t = setup();
  session(t, 's1');
  t.store.recordBranch('s1', 'Org/repo', 'feature');
  t.store.recordBranch('s1', 'Org/repo', 'other'); // session has since switched branches
  t.pr('aaa');
  t.setChecks([t.run('completed', 'success')]);
  await t.evaluate();
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, 's1');
  assert.equal(t.log[0].op, 'thread');
});

test('prefers the session that most recently worked on the branch', async () => {
  const t = setup();
  session(t, 'old');
  session(t, 'new');
  t.store.recordBranch('old', 'Org/repo', 'feature');
  await new Promise((r) => setTimeout(r, 5));
  t.store.recordBranch('new', 'Org/repo', 'feature');
  t.pr('aaa');
  await t.evaluate();
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, 'new');
});

test('a PR that arrives before its session reports the branch is linked later', async () => {
  const t = setup();
  t.pr('aaa');
  await t.evaluate();
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, null);
  session(t, 's1');
  t.store.recordBranch('s1', 'Org/repo', 'feature');
  t.alerts.onBranchSeen('s1', 'Org/repo', 'feature');
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, 's1');
  assert.match(t.store.recentEvents('s1')[0].summary ?? '', /Org\/repo#7 linked/);
});

test('a PR set by hand is never re-linked automatically', async () => {
  const t = setup();
  session(t, 's1');
  t.store.recordBranch('s1', 'Org/repo', 'feature');
  t.pr('aaa');
  assert.equal(t.store.setPrSession('Org/repo', 7, null), true); // detached
  await t.evaluate();
  t.alerts.onBranchSeen('s1', 'Org/repo', 'feature');
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, null);
  // Later pushes don't undo it either.
  t.pr('bbb');
  await t.evaluate();
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, null);
});

test('a PR from the default branch is not linked to whoever sits on main', async () => {
  const t = setup();
  session(t, 's1');
  t.store.recordBranch('s1', 'Org/repo', 'main');
  t.pr('aaa', { head_ref: 'main' });
  await t.evaluate();
  assert.equal(t.store.getPr('Org/repo', 7)!.session_id, null);
});
