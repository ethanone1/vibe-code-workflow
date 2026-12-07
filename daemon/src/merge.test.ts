import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.VCF_DATA_DIR = mkdtempSync(join(tmpdir(), 'vcf-merge-'));

const { makeStore, openDb } = await import('./db.ts');
const { GithubError } = await import('./github.ts');
const { createMerger, pickMergeMethod } = await import('./merge.ts');
const { mergeValue, parseMergeValue, prMessage } = await import('./prs.ts');

const SHA = 'abc1234def';

function setup(opts: { pull?: Record<string, unknown>; repo?: Record<string, unknown>; mergeError?: InstanceType<typeof GithubError>; deleteError?: InstanceType<typeof GithubError>; checks?: readonly { conclusion: string | null; status: string }[] } = {}) {
  const store = makeStore(openDb(':memory:'));
  store.upsertPr({
    repo: 'Org/repo', number: 7, title: 'Add thing', head_ref: 'feature/x', head_sha: SHA, base_ref: 'main', author: 'me',
    state: 'open', draft: 0, merged: 0, url: 'https://github.com/Org/repo/pull/7', installation_id: 1, additions: 1, deletions: 0, changed_files: 1,
  });
  store.insertSession({ id: 's1', cwd: '/x', repo: 'Org/repo', branch: 'feature/x', title: 't', color: 0, status: 'waiting', transcript_path: null, permission_mode: null });
  store.updatePr('Org/repo', 7, { session_id: 's1' });
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const merged: number[] = [];
  const gh = async <T,>(path: string, o: { method?: string; body?: unknown }): Promise<T> => {
    const method = o.method ?? 'GET';
    calls.push({ method, path, body: o.body });
    if (method === 'GET' && path === '/repos/Org/repo/pulls/7') {
      return { state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean', head: { ref: 'feature/x', sha: SHA, repo: { full_name: 'Org/repo' } }, base: { repo: { full_name: 'Org/repo' } }, ...opts.pull } as T;
    }
    if (method === 'GET' && path === '/repos/Org/repo') return { allow_squash_merge: true, allow_merge_commit: true, ...opts.repo } as T;
    if (method === 'PUT') {
      if (opts.mergeError) throw opts.mergeError;
      return { merged: true } as T;
    }
    if (method === 'DELETE') {
      if (opts.deleteError) throw opts.deleteError;
      return {} as T;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const checks = (opts.checks ?? [{ status: 'completed', conclusion: 'success' }]).map((c, i) => ({ kind: 'run' as const, name: `c${i}`, url: null, ...c }));
  const merger = createMerger({ store, gh, fetchChecks: async () => checks, onMerged: (pr) => void merged.push(pr.number) });
  return { store, calls, merged, merge: (sha = SHA) => merger.merge('Org/repo', 7, sha, 'test') };
}

test('squash-merges the exact commit, deletes the branch, and marks the PR merged', async () => {
  const t = setup();
  const r = await t.merge();
  assert.deepEqual(r, { ok: true, method: 'squash', sha: SHA, branchDeleted: true, note: undefined });
  const put = t.calls.find((c) => c.method === 'PUT')!;
  assert.equal(put.path, '/repos/Org/repo/pulls/7/merge');
  assert.deepEqual(put.body, { merge_method: 'squash', sha: SHA });
  assert.equal(t.calls.find((c) => c.method === 'DELETE')!.path, '/repos/Org/repo/git/refs/heads/feature/x');
  const pr = t.store.getPr('Org/repo', 7)!;
  assert.equal(pr.state, 'closed');
  assert.equal(pr.merged, 1);
  assert.deepEqual(t.merged, [7]);
  assert.match(t.store.recentEvents('s1')[0].summary ?? '', /merged \(squash\) via test/);
});

test('uses the merge method the repo allows', () => {
  assert.equal(pickMergeMethod({ allow_squash_merge: true }), 'squash');
  assert.equal(pickMergeMethod({ allow_squash_merge: false, allow_merge_commit: true }), 'merge');
  assert.equal(pickMergeMethod({ allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: true }), 'rebase');
  assert.equal(pickMergeMethod({ allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: false }), null);
});

test('leaves the branch to GitHub when the repo auto-deletes branches', async () => {
  const t = setup({ repo: { delete_branch_on_merge: true } });
  const r = await t.merge();
  assert.ok(r.ok && r.branchDeleted);
  assert.equal(t.calls.some((c) => c.method === 'DELETE'), false);
});

test('never deletes a branch that lives in a fork', async () => {
  const t = setup({ pull: { head: { ref: 'feature/x', sha: SHA, repo: { full_name: 'someone/fork' } } } });
  const r = await t.merge();
  assert.ok(r.ok && !r.branchDeleted && /fork/.test(r.note ?? ''));
  assert.equal(t.calls.some((c) => c.method === 'DELETE'), false);
});

test('refuses when new commits were pushed since CI passed', async () => {
  const t = setup();
  const r = await t.merge('0000000');
  assert.ok(!r.ok && /New commits/.test(r.reason));
  assert.equal(t.calls.some((c) => c.method === 'PUT'), false);
  assert.equal(t.store.getPr('Org/repo', 7)!.merged, 0);
});

test('refuses on merge conflicts, drafts, and CI that failed or is running', async () => {
  for (const [opts, re] of [
    [{ pull: { mergeable: false, mergeable_state: 'dirty' } }, /conflicts/],
    [{ pull: { draft: true } }, /draft/],
    [{ checks: [{ status: 'completed', conclusion: 'failure' }] }, /failing/],
    [{ checks: [{ status: 'in_progress', conclusion: null }] }, /still running/],
  ] as const) {
    const t = setup(opts);
    const r = await t.merge();
    assert.ok(!r.ok && re.test(r.reason), `${JSON.stringify(opts)} -> ${JSON.stringify(r)}`);
    assert.equal(t.calls.some((c) => c.method === 'PUT'), false);
  }
});

test("shows GitHub's reason when it refuses the merge (e.g. required reviews)", async () => {
  const t = setup({ mergeError: new GithubError(405, 'GitHub 405 on /repos/Org/repo/pulls/7/merge: {"message":"At least 1 approving review is required by reviewers with write access."}') });
  const r = await t.merge();
  assert.deepEqual(r, { ok: false, reason: 'At least 1 approving review is required by reviewers with write access.' });
  assert.equal(t.store.getPr('Org/repo', 7)!.merged, 0);
  assert.equal(t.calls.some((c) => c.method === 'DELETE'), false);
});

test('a branch that cannot be deleted is reported, but the merge stands', async () => {
  const t = setup({ deleteError: new GithubError(403, 'GitHub 403: {"message":"Branch is protected"}') });
  const r = await t.merge();
  assert.ok(r.ok && !r.branchDeleted && /Branch is protected/.test(r.note ?? ''));
});

test('the Slack "PR ready" alert has a Merge button with a confirmation', () => {
  const t = setup();
  const pr = t.store.getPr('Org/repo', 7)!;
  const msg = prMessage(pr, 'passed', [{ kind: 'run', name: 'test', status: 'completed', conclusion: 'success' }], {});
  const buttons = (msg.blocks.find((b) => b.type === 'actions') as { elements: { action_id: string; value?: string; confirm?: unknown }[] }).elements;
  const merge = buttons.find((b) => b.action_id === 'pr_merge')!;
  assert.ok(merge.confirm);
  assert.deepEqual(parseMergeValue(merge.value!), { repo: 'Org/repo', number: 7, sha: SHA });
  assert.equal(mergeValue(pr), `Org/repo#7@${SHA}`);
  assert.equal(parseMergeValue('evil'), null);
  // Other states have no Merge button.
  const failed = prMessage(pr, 'failed', [], {});
  assert.equal(JSON.stringify(failed).includes('pr_merge'), false);
});
