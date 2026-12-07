import { createHmac, createSign, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import type { CheckRow, Store } from './db.ts';

// ---------------------------------------------------------------------------
// App credentials: from .env, or from the files the manifest setup flow writes
// to the data dir (~/.vcf/github-app.json + github-app.pem).
// ---------------------------------------------------------------------------

export interface GithubAppCreds {
  appId: string;
  slug: string | null;
  htmlUrl: string | null;
  privateKey: string;
  webhookSecret: string;
}

const savedJson = () => join(config.dataDir, 'github-app.json');
const savedPem = () => join(config.dataDir, 'github-app.pem');

let cached: GithubAppCreds | null | undefined;

export function githubCreds(): GithubAppCreds | null {
  if (cached !== undefined) return cached;
  cached = null;
  try {
    if (config.githubAppId && config.githubPrivateKeyPath && config.githubWebhookSecret) {
      cached = {
        appId: config.githubAppId,
        slug: null,
        htmlUrl: null,
        privateKey: readFileSync(config.githubPrivateKeyPath, 'utf8'),
        webhookSecret: config.githubWebhookSecret,
      };
    } else if (existsSync(savedJson()) && existsSync(savedPem())) {
      const j = JSON.parse(readFileSync(savedJson(), 'utf8')) as { id: number; slug: string; html_url: string; webhook_secret: string };
      cached = { appId: String(j.id), slug: j.slug, htmlUrl: j.html_url, privateKey: readFileSync(savedPem(), 'utf8'), webhookSecret: j.webhook_secret };
    }
  } catch (err) {
    console.error('[vcf] github: could not load app credentials:', err);
  }
  return cached;
}

/** Writes what GitHub returned from the manifest conversion. Secrets stay in the data dir, never in the repo. */
function saveCreds(r: { id: number; slug: string; html_url: string; pem: string; webhook_secret: string }) {
  writeFileSync(savedPem(), r.pem, { mode: 0o600 });
  writeFileSync(savedJson(), JSON.stringify({ id: r.id, slug: r.slug, html_url: r.html_url, webhook_secret: r.webhook_secret }, null, 2), { mode: 0o600 });
  cached = undefined;
  tokens.clear();
}

// ---------------------------------------------------------------------------
// Webhook signature
// ---------------------------------------------------------------------------

export function verifyGithubSignature(rawBody: string | Buffer, signature: string | undefined, secret = githubCreds()?.webhookSecret) {
  if (!secret || !signature) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// API auth: app JWT (RS256) -> installation token, cached until near expiry.
// ---------------------------------------------------------------------------

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function appJwt(appId: string, privateKey: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  // iat 60 s in the past for clock drift; GitHub allows at most 10 minutes total.
  const body = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 9 * 60, iss: appId }));
  const sig = createSign('RSA-SHA256').update(`${header}.${body}`).sign(privateKey);
  return `${header}.${body}.${b64url(sig)}`;
}

const tokens = new Map<number, { token: string; expiresAt: number }>();

async function installationToken(installationId: number) {
  const hit = tokens.get(installationId);
  if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit.token;
  const r = await githubApi<{ token: string; expires_at: string }>(`/app/installations/${installationId}/access_tokens`, { method: 'POST', as: 'app' });
  tokens.set(installationId, { token: r.token, expiresAt: Date.parse(r.expires_at) });
  return r.token;
}

export class GithubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Calls the GitHub REST API as the app (JWT) or as an installation (token). */
export async function githubApi<T>(
  path: string,
  opts: { method?: string; body?: unknown; as: 'app' } | { method?: string; body?: unknown; installationId: number },
): Promise<T> {
  const creds = githubCreds();
  if (!creds) throw new GithubError(0, 'GitHub App is not set up');
  const auth = 'as' in opts ? `Bearer ${appJwt(creds.appId, creds.privateKey)}` : `token ${await installationToken(opts.installationId)}`;
  const res = await fetch(`https://api.github.com${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: auth,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'vibe-code-flow',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new GithubError(res.status, `GitHub ${res.status} on ${path}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

// ---------------------------------------------------------------------------
// Manifest flow: one-click app creation, like the Slack manifest.
// ---------------------------------------------------------------------------

export function appManifest(publicBaseUrl: string, name: string) {
  return {
    name,
    url: publicBaseUrl,
    description: 'Vibe Code Flow: PR and CI alerts for my Claude Code workflows.',
    hook_attributes: { url: `${publicBaseUrl}/github/webhook`, active: true },
    redirect_url: `${publicBaseUrl}/github/setup/callback`,
    public: false,
    default_permissions: {
      pull_requests: 'write',
      checks: 'read',
      statuses: 'read',
      contents: 'write',
      metadata: 'read',
    },
    default_events: ['pull_request', 'pull_request_review', 'check_suite', 'check_run', 'status'],
  };
}

const setupStates = new Map<string, number>();

export function newSetupState() {
  const s = randomBytes(16).toString('hex');
  setupStates.set(s, Date.now());
  return s;
}

export function takeSetupState(s: string | undefined) {
  if (!s) return false;
  const at = setupStates.get(s);
  setupStates.delete(s);
  return at !== undefined && Date.now() - at < 60 * 60_000;
}

export async function convertManifestCode(code: string) {
  if (!/^[\w-]+$/.test(code)) throw new GithubError(400, 'bad code');
  const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'vibe-code-flow' },
  });
  const text = await res.text();
  if (!res.ok) throw new GithubError(res.status, `GitHub ${res.status}: ${text.slice(0, 300)}`);
  const r = JSON.parse(text) as { id: number; slug: string; html_url: string; pem: string; webhook_secret: string };
  saveCreds(r);
  return r;
}

const escHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title>
<style>body{font:16px system-ui,sans-serif;background:#0f172a;color:#e2e8f0;max-width:40rem;margin:2rem auto;padding:0 1rem}
a{color:#60a5fa}input{font:inherit;padding:.4rem;width:100%;box-sizing:border-box}button{font:inherit;padding:.5rem 1rem;margin-top:1rem}
code{background:#1e293b;padding:0 .3rem;border-radius:4px}</style></head><body>${body}</body></html>`;

export function setupPage(publicBaseUrl: string) {
  const creds = githubCreds();
  if (creds) {
    const install = creds.htmlUrl ? `<p><a href="${escHtml(creds.htmlUrl)}/installations/new">Install it on your account or repos</a></p>` : '';
    return page('GitHub App', `<h1>GitHub App is set up</h1><p>App ID <code>${escHtml(creds.appId)}</code>${creds.slug ? ` (<code>${escHtml(creds.slug)}</code>)` : ''}.</p>${install}`);
  }
  const state = newSetupState();
  const host = new URL(publicBaseUrl).hostname;
  // GitHub App names are unique across GitHub and at most 34 characters.
  const name = `VCF ${host}`.slice(0, 34);
  const manifest = JSON.stringify(appManifest(publicBaseUrl, name));
  return page(
    'Create GitHub App',
    `<h1>Create the GitHub App</h1>
<p>This sends you to GitHub with the app's settings filled in. GitHub then sends you back here and the daemon saves the app's key and webhook secret in its data folder.</p>
<form id="f" method="post" action="https://github.com/settings/apps/new?state=${state}">
<label>Organization that owns the repos (blank = your personal account)<input id="o" placeholder="my-org" pattern="[A-Za-z0-9-]*"></label>
<p><small>You must be an owner or GitHub App manager of the organization.</small></p>
<label>App name (must be unique on GitHub)<input id="n" value="${escHtml(name)}" maxlength="34"></label>
<input type="hidden" name="manifest" id="m">
<button type="submit">Create on GitHub</button></form>
<script>const m=${manifest.replace(/</g, '\\u003c')};const f=document.getElementById('f');f.onsubmit=()=>{const o=document.getElementById('o').value.trim();f.action=(o?'https://github.com/organizations/'+encodeURIComponent(o)+'/settings/apps/new':'https://github.com/settings/apps/new')+'?state=${state}';m.name=document.getElementById('n').value;document.getElementById('m').value=JSON.stringify(m)}</script>`,
  );
}

export function setupDonePage(r: { id: number; slug: string; html_url: string }) {
  return page(
    'GitHub App created',
    `<h1>GitHub App created</h1><p><code>${escHtml(r.slug)}</code> (ID ${r.id}). Its key and webhook secret are saved in the daemon's data folder.</p>
<p><a href="${escHtml(r.html_url)}/installations/new">Next: install it on your account</a>. Pick the organization (or account) and choose <b>All repositories</b> to get PRs from every repo.</p>`,
  );
}

export const setupErrorPage = (msg: string) => page('GitHub setup failed', `<h1>GitHub setup failed</h1><p>${escHtml(msg)}</p><p><a href="/github/setup">Try again</a></p>`);

// ---------------------------------------------------------------------------
// Webhook events -> store
// ---------------------------------------------------------------------------

interface Repo {
  full_name: string;
}
interface PullRequest {
  number: number;
  title: string;
  state: 'open' | 'closed';
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  user?: { login: string };
  additions?: number;
  deletions?: number;
  changed_files?: number;
}
export interface GithubPayload {
  action?: string;
  repository?: Repo;
  installation?: { id: number };
  pull_request?: PullRequest;
  check_run?: { name: string; head_sha: string; status: string; conclusion: string | null; html_url?: string; app?: { slug?: string } };
  check_suite?: { head_sha: string; status: string; conclusion: string | null; app?: { slug?: string } };
  // status event
  sha?: string;
  context?: string;
  state?: string;
  target_url?: string | null;
}

/** Applies one webhook event to the store. Returns a short summary for the log. */
export function applyGithubEvent(store: Store, event: string, p: GithubPayload): string {
  const repo = p.repository?.full_name;
  if (!repo) return `${event}: ignored (no repository)`;
  const inst = p.installation?.id ?? null;

  switch (event) {
    case 'pull_request': {
      const pr = p.pull_request;
      if (!pr) return 'pull_request: ignored (no pull_request)';
      store.upsertPr({
        repo,
        number: pr.number,
        title: pr.title,
        head_ref: pr.head.ref,
        head_sha: pr.head.sha,
        base_ref: pr.base.ref,
        author: pr.user?.login ?? null,
        state: pr.state,
        draft: pr.draft ? 1 : 0,
        merged: pr.merged || pr.merged_at ? 1 : 0,
        url: pr.html_url,
        installation_id: inst,
        additions: pr.additions ?? null,
        deletions: pr.deletions ?? null,
        changed_files: pr.changed_files ?? null,
      });
      return `pull_request ${p.action} ${repo}#${pr.number}`;
    }
    case 'pull_request_review': {
      const pr = p.pull_request;
      if (pr) store.touchPr(repo, pr.number);
      return `pull_request_review ${p.action} ${repo}#${pr?.number ?? '?'}`;
    }
    case 'check_run': {
      const r = p.check_run;
      if (!r) return 'check_run: ignored';
      store.upsertCheck({ repo, head_sha: r.head_sha, kind: 'run', name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url ?? null });
      return `check_run ${r.name} ${r.conclusion ?? r.status} ${repo}@${r.head_sha.slice(0, 7)}`;
    }
    case 'check_suite': {
      const s = p.check_suite;
      if (!s) return 'check_suite: ignored';
      store.upsertCheck({ repo, head_sha: s.head_sha, kind: 'suite', name: s.app?.slug ?? 'suite', status: s.status, conclusion: s.conclusion, url: null });
      return `check_suite ${s.app?.slug ?? ''} ${s.conclusion ?? s.status} ${repo}@${s.head_sha.slice(0, 7)}`;
    }
    case 'status': {
      if (!p.sha || !p.context || !p.state) return 'status: ignored';
      const pending = p.state === 'pending';
      store.upsertCheck({
        repo,
        head_sha: p.sha,
        kind: 'status',
        name: p.context,
        status: pending ? 'in_progress' : 'completed',
        conclusion: pending ? null : p.state,
        url: p.target_url ?? null,
      });
      return `status ${p.context} ${p.state} ${repo}@${p.sha.slice(0, 7)}`;
    }
    default:
      return `${event}: ignored`;
  }
}

/** The CI verdict for a commit, from its check runs and commit statuses (suites are summaries, so skipped). */
export function ciState(checks: Pick<CheckRow, 'kind' | 'status' | 'conclusion'>[]): 'none' | 'pending' | 'passed' | 'failed' {
  const relevant = checks.filter((c) => c.kind !== 'suite');
  if (relevant.length === 0) return 'none';
  const bad = new Set(['failure', 'error', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
  if (relevant.some((c) => c.conclusion && bad.has(c.conclusion))) return 'failed';
  if (relevant.some((c) => c.status !== 'completed')) return 'pending';
  return 'passed';
}
