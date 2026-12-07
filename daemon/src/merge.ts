import type { CheckRow, PrRow, Store } from './db.ts';
import { ciState, GithubError } from './github.ts';

type Check = Omit<CheckRow, 'repo' | 'head_sha' | 'updated_at'>;
type Gh = <T>(path: string, opts: { method?: string; body?: unknown; installationId: number }) => Promise<T>;

export type MergeResult =
  | { ok: true; method: string; sha: string; branchDeleted: boolean; note?: string }
  | { ok: false; reason: string };

export interface MergerDeps {
  store: Store;
  gh: Gh;
  fetchChecks: (pr: PrRow) => Promise<Check[] | null>;
  /** Called after a merge so the Slack message and workflow catch up at once (the webhook follows later). */
  onMerged?: (pr: PrRow) => void;
}

interface GhPull {
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  mergeable_state: string;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
}

interface GhRepo {
  allow_squash_merge?: boolean;
  allow_merge_commit?: boolean;
  allow_rebase_merge?: boolean;
  delete_branch_on_merge?: boolean;
}

/** Squash when the repo allows it, else a merge commit, else rebase. */
export function pickMergeMethod(r: GhRepo): 'squash' | 'merge' | 'rebase' | null {
  if (r.allow_squash_merge !== false) return 'squash';
  if (r.allow_merge_commit !== false) return 'merge';
  if (r.allow_rebase_merge !== false) return 'rebase';
  return null;
}

/** GitHub's own words, minus the JSON wrapper. */
function why(err: unknown) {
  if (err instanceof GithubError) {
    const m = err.message.match(/"message":"([^"]+)"/);
    return m ? m[1] : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export function createMerger(deps: MergerDeps) {
  const { store, gh } = deps;
  const inFlight = new Set<string>();

  /**
   * Merges a PR, but only the exact commit you saw pass CI (`expectedSha`).
   * Anything GitHub refuses comes back as `{ ok: false, reason }`, and nothing is merged.
   */
  async function merge(repo: string, number: number, expectedSha: string, via: string): Promise<MergeResult> {
    const key = `${repo}#${number}`;
    if (inFlight.has(key)) return { ok: false, reason: 'A merge of this PR is already running.' };
    inFlight.add(key);
    try {
      const pr = store.getPr(repo, number);
      if (!pr) return { ok: false, reason: 'Unknown PR.' };
      if (!pr.installation_id) return { ok: false, reason: 'This PR has no GitHub App installation, so it cannot be merged from here.' };
      const installationId = pr.installation_id;

      let pull: GhPull;
      let settings: GhRepo;
      try {
        [pull, settings] = await Promise.all([
          gh<GhPull>(`/repos/${repo}/pulls/${number}`, { installationId }),
          gh<GhRepo>(`/repos/${repo}`, { installationId }),
        ]);
      } catch (err) {
        return { ok: false, reason: `Couldn't read the PR from GitHub: ${why(err)}` };
      }
      if (pull.merged) return { ok: false, reason: 'Already merged.' };
      if (pull.state !== 'open') return { ok: false, reason: 'The PR is closed.' };
      if (pull.draft) return { ok: false, reason: 'The PR is a draft.' };
      if (pull.head.sha !== expectedSha) {
        return { ok: false, reason: 'New commits were pushed since you looked. Wait for CI on the new commit, then merge again.' };
      }
      if (pull.mergeable === false || pull.mergeable_state === 'dirty') return { ok: false, reason: 'The PR has merge conflicts.' };

      // CI must still be green on this exact commit (a re-run may have failed since the alert).
      const fresh = await deps.fetchChecks(pr).catch(() => null);
      if (fresh) store.replaceChecks(repo, expectedSha, fresh);
      const ci = ciState(store.checksFor(repo, expectedSha));
      if (ci === 'failed') return { ok: false, reason: 'CI is failing on this commit.' };
      if (ci === 'pending') return { ok: false, reason: 'CI is still running on this commit.' };

      const method = pickMergeMethod(settings);
      if (!method) return { ok: false, reason: 'The repo allows no merge method.' };

      try {
        await gh(`/repos/${repo}/pulls/${number}/merge`, { method: 'PUT', installationId, body: { merge_method: method, sha: expectedSha } });
      } catch (err) {
        // 405: not mergeable (required reviews, branch protection). 409: head moved. 422: invalid.
        return { ok: false, reason: why(err) };
      }

      // Delete the branch, unless GitHub does it for us or it lives in a fork.
      let branchDeleted = Boolean(settings.delete_branch_on_merge);
      let note: string | undefined;
      const sameRepo = pull.head.repo?.full_name.toLowerCase() === pull.base.repo.full_name.toLowerCase();
      if (!branchDeleted && sameRepo) {
        try {
          await gh(`/repos/${repo}/git/refs/heads/${pull.head.ref.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', installationId });
          branchDeleted = true;
        } catch (err) {
          if (err instanceof GithubError && err.status === 422) branchDeleted = true; // already gone
          else note = `Merged, but the branch wasn't deleted: ${why(err)}`;
        }
      } else if (!sameRepo) note = 'Merged. The branch is in a fork, so it was left alone.';

      store.upsertPr({ ...pr, state: 'closed', merged: 1 });
      if (pr.session_id) store.addEvent(pr.session_id, 'PullRequest', `${repo}#${number} merged (${method}) via ${via}`);
      deps.onMerged?.(store.getPr(repo, number)!);
      return { ok: true, method, sha: expectedSha, branchDeleted, note };
    } finally {
      inFlight.delete(key);
    }
  }

  return { merge };
}

export type Merger = ReturnType<typeof createMerger>;
