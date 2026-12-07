import { colorFor } from './colors.ts';
import type { CheckRow, PrRow, SessionRow, Store } from './db.ts';
import { ciState, githubApi, githubCreds, type GithubPayload } from './github.ts';
import * as slack from './slack.ts';

type Verdict = 'pending' | 'passed' | 'failed' | 'draft' | 'merged' | 'closed';
type Msg = Omit<slack.SlackMessage, 'color' | 'threadTs' | 'broadcast'>;
type Check = Omit<CheckRow, 'repo' | 'head_sha' | 'updated_at'>;

export interface PrAlertDeps {
  store: Store;
  /** Post into a workflow's Slack thread (broadcast, so it notifies). Returns the message ts. */
  postInSession: (s: SessionRow, msg: Msg) => Promise<string>;
  post: (msg: slack.SlackMessage) => Promise<string>;
  update: (ts: string, msg: Omit<slack.SlackMessage, 'threadTs' | 'broadcast'>) => Promise<void>;
  /** Full check list for a commit from GitHub, or null to use what the webhooks stored. */
  fetchChecks: (pr: PrRow) => Promise<Check[] | null>;
  /** A PR whose commit has no checks at all after this long counts as passed. */
  noCiWaitSeconds: number;
  /** Many check events arrive together; wait this long after the last one before looking. */
  debounceMs: number;
  /** Lower-case GitHub logins whose PRs alert. Empty = everyone. PRs linked to a session always alert. */
  authors?: string[];
  now?: () => number;
  /** A PR with no session on its branch may take the workflow of a Linear card it names. */
  sessionForPr?: (pr: PrRow) => SessionRow | undefined;
  /** A PR got a workflow automatically (cards it names can follow). */
  onLinked?: (pr: PrRow, sessionId: string) => void;
}

const NO_SESSION_COLOR = '#64748B';

/** Reads every check run and commit status on the PR's head commit from the GitHub API. */
export async function fetchChecksFromGithub(pr: PrRow): Promise<Check[] | null> {
  if (!pr.installation_id || !githubCreds()) return null;
  const installationId = pr.installation_id;
  const base = `/repos/${pr.repo}/commits/${pr.head_sha}`;
  const out: Check[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await githubApi<{ total_count: number; check_runs: { name: string; status: string; conclusion: string | null; html_url: string | null }[] }>(
      `${base}/check-runs?per_page=100&page=${page}`,
      { installationId },
    );
    for (const c of r.check_runs) out.push({ kind: 'run', name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url });
    if (r.check_runs.length < 100 || out.length >= r.total_count) break;
  }
  const st = await githubApi<{ statuses: { context: string; state: string; target_url: string | null }[] }>(`${base}/status?per_page=100`, { installationId });
  for (const s of st.statuses) {
    const pending = s.state === 'pending';
    out.push({ kind: 'status', name: s.context, status: pending ? 'in_progress' : 'completed', conclusion: pending ? null : s.state, url: s.target_url });
  }
  return out;
}

const BAD = new Set(['failure', 'error', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);

export function createPrAlerts(deps: PrAlertDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const chains = new Map<string, Promise<unknown>>();
  const key = (repo: string, n: number) => `${repo}#${n}`;

  /** Evaluate a PR soon. Later calls push it back (debounce). */
  function schedule(repo: string, number: number, delayMs = deps.debounceMs) {
    const k = key(repo, number);
    clearTimeout(timers.get(k));
    const t = setTimeout(() => {
      timers.delete(k);
      void evaluate(repo, number);
    }, delayMs);
    t.unref?.(); // the servers keep the daemon alive; a pending timer shouldn't
    timers.set(k, t);
  }

  /** Called after a webhook event has been stored. */
  function onGithubEvent(event: string, p: GithubPayload) {
    const repo = p.repository?.full_name;
    if (!repo) return;
    if (event === 'pull_request' && p.pull_request) {
      schedule(repo, p.pull_request.number);
      return;
    }
    let sha: string | undefined;
    if (event === 'check_run' && p.check_run?.status === 'completed') sha = p.check_run.head_sha;
    if (event === 'check_suite' && p.check_suite?.status === 'completed') sha = p.check_suite.head_sha;
    if (event === 'status' && p.state && p.state !== 'pending') sha = p.sha;
    if (!sha) return;
    for (const pr of store.prsForSha(repo, sha)) schedule(repo, pr.number);
  }

  /** On startup: look at every open PR again (timers for the no-CI wait don't survive a restart). */
  function resumeAll() {
    for (const pr of store.listPrs('open')) schedule(pr.repo, pr.number, 2000);
  }

  function evaluate(repo: string, number: number) {
    const k = key(repo, number);
    const prev = chains.get(k) ?? Promise.resolve();
    const next = prev.then(() => evaluateNow(repo, number)).catch((err) => console.error(`[vcf] PR ${k}:`, err instanceof Error ? err.message : err));
    chains.set(k, next);
    return next;
  }

  function linkedSession(pr: PrRow) {
    if (pr.session_id) return store.getSession(pr.session_id);
    if (pr.link_manual || pr.head_ref === pr.base_ref) return undefined;
    const s = store.sessionForBranch(pr.repo, pr.head_ref) ?? deps.sessionForPr?.(pr);
    if (s) link(pr, s.id);
    return s;
  }

  function link(pr: PrRow, sessionId: string) {
    store.updatePr(pr.repo, pr.number, { session_id: sessionId });
    store.addEvent(sessionId, 'PullRequest', `${pr.repo}#${pr.number} linked: ${pr.title}`);
    deps.onLinked?.(pr, sessionId);
  }

  /** A session reported a branch: attach any open PR on it that had no workflow yet. */
  function onBranchSeen(sessionId: string, repo: string, branch: string) {
    for (const pr of store.unlinkedPrsOnBranch(repo, branch)) {
      link(pr, sessionId);
      schedule(pr.repo, pr.number);
    }
  }

  async function evaluateNow(repo: string, number: number) {
    let pr = store.getPr(repo, number);
    if (!pr) return;
    const session = linkedSession(pr);
    pr = store.getPr(repo, number)!;
    const authors = deps.authors ?? [];
    if (!session && authors.length && !authors.includes((pr.author ?? '').toLowerCase())) return;

    let verdict: Verdict;
    let checks: Check[] = [];
    let noCi = false;
    if (pr.state === 'closed') verdict = pr.merged ? 'merged' : 'closed';
    else if (pr.draft) verdict = 'draft';
    else {
      let fresh: Check[] | null = null;
      try {
        fresh = await deps.fetchChecks(pr);
      } catch (err) {
        console.error(`[vcf] PR ${key(repo, number)}: could not read checks from GitHub, using stored ones:`, err instanceof Error ? err.message : err);
      }
      if (fresh) store.replaceChecks(repo, pr.head_sha, fresh);
      checks = store.checksFor(repo, pr.head_sha);
      const ci = ciState(checks);
      if (ci === 'none') {
        const seen = pr.head_seen_at ? Date.parse(pr.head_seen_at) : now();
        const left = deps.noCiWaitSeconds * 1000 - (now() - seen);
        if (left > 0) {
          schedule(repo, number, left + 500);
          verdict = 'pending';
        } else {
          verdict = 'passed';
          noCi = true;
        }
      } else verdict = ci;
    }

    const state = `${verdict}:${pr.head_sha}`;
    if (state === pr.alert_state) return;

    const color = session ? colorFor(session.color).hex : NO_SESSION_COLOR;
    const msg = prMessage(pr, verdict, checks, { session, noCi });

    if (verdict === 'passed' && pr.alerted_sha !== pr.head_sha) {
      // A new commit is ready: alert (this notifies). Retire the older message first.
      if (pr.slack_ts) {
        const old = pr.slack_ts;
        await deps.update(old, { ...prMessage(pr, 'superseded', [], { session }), color }).catch((err) => console.error('[vcf] retire PR message:', err));
      }
      const ts = session ? await deps.postInSession(session, msg) : await deps.post({ ...msg, color });
      store.updatePr(repo, number, { slack_ts: ts, alerted_sha: pr.head_sha, alert_state: state });
      if (session) store.addEvent(session.id, 'PullRequest', `${repo}#${number} ready: CI passed`);
      return;
    }

    // Everything else edits the existing message quietly. Before the first alert there is nothing to edit.
    if (pr.slack_ts) await deps.update(pr.slack_ts, { ...msg, color });
    store.updatePr(repo, number, { alert_state: state });
  }

  return { onGithubEvent, onBranchSeen, schedule, evaluate, resumeAll };
}

export type PrAlerts = ReturnType<typeof createPrAlerts>;

/** What the Slack Merge button carries: the PR and the exact commit that passed CI. */
export const mergeValue = (pr: Pick<PrRow, 'repo' | 'number' | 'head_sha'>) => `${pr.repo}#${pr.number}@${pr.head_sha}`;

export function parseMergeValue(v: string) {
  const m = v.match(/^([\w.-]+\/[\w.-]+)#(\d+)@([0-9a-f]{7,40})$/i);
  return m ? { repo: m[1], number: Number(m[2]), sha: m[3] } : null;
}

/** The PR's page in the web app. */
export const prPath = (pr: Pick<PrRow, 'repo' | 'number'>) => `/prs/${pr.repo}/${pr.number}`;

export function prMessage(
  pr: PrRow,
  verdict: Verdict | 'superseded',
  checks: Pick<Check, 'kind' | 'name' | 'status' | 'conclusion'>[],
  opts: { session?: SessionRow; noCi?: boolean },
): Msg {
  const tag = opts.session ? colorFor(opts.session.color).emoji : '🔀';
  const ref = `${pr.repo}#${pr.number}`;
  const title = `<${pr.url}|${slack.esc(slack.truncate(pr.title, 150))}>`;
  const size =
    pr.additions != null && pr.deletions != null
      ? ` · +${pr.additions} −${pr.deletions}${pr.changed_files != null ? ` in ${pr.changed_files} file${pr.changed_files === 1 ? '' : 's'}` : ''}`
      : '';
  const where = slack.context(`${slack.esc(ref)} · \`${slack.esc(pr.head_ref)}\` → \`${slack.esc(pr.base_ref)}\`${size}`);
  const open = slack.actions(
    slack.button('Open PR', { actionId: 'open', url: slack.appLink(prPath(pr)) }),
    slack.button('GitHub', { actionId: 'open_github', url: pr.url }),
  );

  const relevant = checks.filter((c) => c.kind !== 'suite');
  const done = relevant.filter((c) => c.status === 'completed').length;
  const failing = relevant.filter((c) => c.conclusion && BAD.has(c.conclusion)).map((c) => c.name);

  switch (verdict) {
    case 'passed': {
      const ci = opts.noCi ? 'No CI on this commit.' : `✓ ${relevant.length} check${relevant.length === 1 ? '' : 's'} passed`;
      const merge = slack.button('Merge', {
        actionId: 'pr_merge',
        value: mergeValue(pr),
        style: 'primary',
        confirm: { title: 'Merge this PR?', text: `Merge *${slack.esc(slack.truncate(pr.title, 200))}* into \`${slack.esc(pr.base_ref)}\` and delete \`${slack.esc(pr.head_ref)}\`?`, ok: 'Merge' },
      });
      return {
        text: `${tag} PR ready: ${pr.title} (${ref})`,
        blocks: [slack.section(`✅ *PR ready:* ${title}`), where, slack.context(ci), slack.actions(merge, ...(open.elements as slack.Block[]))],
      };
    }
    case 'failed':
      return {
        text: `${tag} CI failed: ${pr.title} (${ref})`,
        blocks: [
          slack.section(`❌ *CI failed:* ${title}`),
          where,
          slack.context(`Failing: ${slack.esc(slack.truncate(failing.join(', ') || 'unknown', 500))}`),
          open,
        ],
      };
    case 'pending':
      return {
        text: `${tag} New commits, CI running: ${pr.title} (${ref})`,
        blocks: [
          slack.section(`⏳ *New commits, CI running:* ${title}`),
          where,
          slack.context(relevant.length ? `${done} of ${relevant.length} checks done` : 'Waiting for checks to start'),
          open,
        ],
      };
    case 'draft':
      return { text: `${tag} Back to draft: ${pr.title}`, blocks: [slack.context(`📝 Back to draft: ${title} · ${slack.esc(ref)}`)] };
    case 'merged':
      return { text: `${tag} Merged: ${pr.title}`, blocks: [slack.context(`🟣 Merged: ${title} · ${slack.esc(ref)}`)] };
    case 'closed':
      return { text: `${tag} Closed: ${pr.title}`, blocks: [slack.context(`⚪ Closed without merging: ${title} · ${slack.esc(ref)}`)] };
    case 'superseded':
      return { text: `${tag} Newer commits: ${pr.title}`, blocks: [slack.context(`↪ Newer commits pushed: ${title} · ${slack.esc(ref)}`)] };
  }
}
