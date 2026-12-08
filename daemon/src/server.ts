import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Hono } from 'hono';
import { colorFor, palette } from './colors.ts';
import { config } from './config.ts';
import { isMine } from './cardAlerts.ts';
import type { CardAttention } from './cardAttention.ts';
import { names, type CardLinker } from './cardLinks.ts';
import type { CardRow, PrRow, Store } from './db.ts';
import { goPage } from './go.ts';
import {
  applyGithubEvent,
  ciState,
  convertManifestCode,
  githubCreds,
  setupDonePage,
  setupErrorPage,
  setupPage,
  takeSetupState,
  verifyGithubSignature,
  type GithubPayload,
} from './github.ts';
import { fetchPrDetail, type PrDetail } from './prDetail.ts';
import { handleLinearWebhook, matchWebhookSecret, type LinearSync, type LinearWebhook, type WebhookSecret } from './linear.ts';
import type { Merger } from './merge.ts';
import { fetchChecksFromGithub, parseMergeValue, type PrAlerts } from './prs.ts';
import * as slack from './slack.ts';
import type { HookPayload, Workflow } from './workflow.ts';

/** Hook app: bound to 127.0.0.1 and never tunneled. Only Claude Code hooks call it. */
export function hookApp(workflow: Workflow) {
  const app = new Hono();
  app.post('/hooks', async (c) => {
    let p: HookPayload;
    try {
      p = await c.req.json<HookPayload>();
    } catch {
      return c.json({ error: 'bad json' }, 400);
    }
    if (!p?.session_id || !p.hook_event_name || !p.cwd) return c.json({ error: 'missing fields' }, 400);

    if (p.hook_event_name === 'PermissionRequest') {
      return c.json(await workflow.handlePermissionRequest(p, c.req.raw.signal));
    }
    // Answer at once so Claude never waits on us; do the work afterwards.
    void workflow.handleEvent(p).catch((err) => console.error('[vcf] hook event failed:', err));
    return c.body(null, 204);
  });
  return app;
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** Public app: the tunnel points here. */
export interface PublicAppOptions {
  prAlerts?: PrAlerts;
  /** Reads a PR's description, files and comments from GitHub (swappable for tests). */
  fetchDetail?: (pr: PrRow) => Promise<PrDetail>;
  fetchChecks?: typeof fetchChecksFromGithub;
  merger?: Merger;
  linear?: { sync: LinearSync; secrets: WebhookSecret[] };
  cards?: CardLinker;
  attention?: CardAttention;
}

export function publicApp(store: Store, workflow: Workflow, opts: PublicAppOptions = {}) {
  const { prAlerts, merger, linear, cards, attention, fetchDetail = fetchPrDetail, fetchChecks = fetchChecksFromGithub } = opts;
  const app = new Hono();

  app.get('/healthz', (c) => c.text('ok'));

  app.get('/go', (c) => {
    const origin = new URL(config.publicBaseUrl).origin;
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.html(goPage(c.req.header('user-agent') ?? '', origin, c.req.query('to') ?? null));
  });

  // Slack interactivity (buttons). Must bypass Cloudflare Access; Slack's signature is the auth.
  app.post('/slack/actions', async (c) => {
    const raw = await c.req.text();
    if (!slack.verifySlackSignature(raw, c.req.header('x-slack-request-timestamp'), c.req.header('x-slack-signature'))) {
      return c.text('bad signature', 401);
    }
    const payload = JSON.parse(new URLSearchParams(raw).get('payload') || '{}') as {
      type?: string;
      user?: { id?: string; name?: string };
      actions?: { action_id: string; value?: string }[];
      message?: { ts?: string; thread_ts?: string };
    };
    for (const a of payload.actions ?? []) {
      if ((a.action_id === 'approval_allow' || a.action_id === 'approval_deny') && a.value) {
        // Ack within Slack's 3 s limit; the decision updates the message itself.
        void workflow.decide(a.value, a.action_id === 'approval_allow' ? 'allowed' : 'denied', 'Slack');
      }
      if (a.action_id === 'pr_merge' && a.value && merger) {
        const target = parseMergeValue(a.value);
        const thread = payload.message?.thread_ts ?? payload.message?.ts;
        if (!target) continue;
        // Ack now (Slack allows 3 s); merge, then say how it went. Success also edits the alert to "Merged".
        void merger.merge(target.repo, target.number, target.sha, 'Slack').then(async (r) => {
          const text = r.ok
            ? `🟣 Merged ${target.repo}#${target.number} (${r.method})${r.branchDeleted ? ', branch deleted' : ''}.${r.note ? ` ${r.note}` : ''}`
            : `⚠️ Couldn't merge ${target.repo}#${target.number}: ${r.reason}`;
          if (r.ok && !r.note) return; // the alert itself now says "Merged"
          await slack
            .post({ text, color: r.ok ? '#A855F7' : '#EAB308', blocks: [slack.section(slack.esc(text))], threadTs: thread ?? null })
            .catch((err) => console.error('[vcf] merge reply:', err));
        });
      }
    }
    return c.body(null, 200);
  });

  // GitHub App webhook. Must bypass Cloudflare Access; the X-Hub-Signature-256 HMAC is the auth.
  app.post('/github/webhook', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (!githubCreds()) return c.text('GitHub App not set up', 503);
    if (!verifyGithubSignature(raw, c.req.header('x-hub-signature-256'))) return c.text('bad signature', 401);
    const event = c.req.header('x-github-event') ?? '';
    const delivery = c.req.header('x-github-delivery') ?? '';
    if (event === 'ping') return c.json({ ok: true, pong: true });
    if (delivery && !store.claimDelivery(delivery, event)) return c.json({ ok: true, duplicate: true });
    let payload: GithubPayload;
    try {
      payload = JSON.parse(raw.toString('utf8')) as GithubPayload;
    } catch {
      return c.text('bad json', 400);
    }
    // Answer GitHub at once (it times out after 10 s); store afterwards.
    setImmediate(() => {
      try {
        console.log(`[vcf] github ${applyGithubEvent(store, event, payload)}`);
        prAlerts?.onGithubEvent(event, payload);
      } catch (err) {
        console.error('[vcf] github event failed:', err);
      }
    });
    return c.json({ ok: true }, 202);
  });

  // Linear webhook. Must bypass Cloudflare Access; the Linear-Signature HMAC is the auth.
  app.post('/linear/webhook', async (c) => {
    if (!linear?.secrets.length) {
      console.warn('[vcf] linear  webhook received but no secret is set (VCF_LINEAR_WEBHOOK_SECRETS)');
      return c.text('Linear webhook not set up', 503);
    }
    const raw = Buffer.from(await c.req.arrayBuffer());
    let payload: LinearWebhook;
    try {
      payload = JSON.parse(raw.toString('utf8')) as LinearWebhook;
    } catch {
      return c.text('bad json', 400);
    }
    const signedBy = matchWebhookSecret(raw, c.req.header('linear-signature'), linear.secrets, payload.webhookTimestamp);
    if (!signedBy) {
      const age = typeof payload.webhookTimestamp === 'number' ? Math.round((Date.now() - payload.webhookTimestamp) / 1000) : null;
      console.warn(`[vcf] linear  webhook rejected (${c.req.header('linear-signature') ? 'no secret matches, or stale' : 'no signature'}; age ${age ?? '?'}s)`);
      return c.text('bad signature', 401);
    }
    // A team's own webhook only speaks for that team.
    const teamId = payload.data?.teamId ?? payload.data?.team?.id;
    const team = teamId ? linear.sync.teamsInfo().find((t) => t.id === teamId) : undefined;
    if (team && signedBy.scope !== '*' && signedBy.scope !== 'public' && signedBy.scope !== team.key) {
      console.warn(`[vcf] linear  webhook for ${team.key} signed with the ${signedBy.scope} secret; ignored`);
      return c.text('wrong team', 401);
    }
    const delivery = c.req.header('linear-delivery') ?? '';
    if (delivery && !store.claimDelivery(`linear:${delivery}`, `linear:${payload.type}`)) return c.json({ ok: true, duplicate: true });
    console.log(`[vcf] linear  ${handleLinearWebhook(linear.sync, payload)}`);
    return c.json({ ok: true });
  });

  // One-click GitHub App creation (manifest flow). Behind Cloudflare Access.
  app.get('/github/setup', (c) => c.html(setupPage(config.publicBaseUrl)));

  app.get('/github/setup/callback', async (c) => {
    if (!takeSetupState(c.req.query('state'))) return c.html(setupErrorPage('This link expired or was already used. Start again.'), 400);
    try {
      return c.html(setupDonePage(await convertManifestCode(c.req.query('code') ?? '')));
    } catch (err) {
      console.error('[vcf] github setup failed:', err);
      return c.html(setupErrorPage(err instanceof Error ? err.message : String(err)), 502);
    }
  });

  // ---- JSON API for the web app (behind Cloudflare Access) ----
  const withColor = <T extends { color: number }>(row: T) => ({ ...row, colorInfo: colorFor(row.color) });

  app.get('/api/palette', (c) => c.json(palette));

  app.get('/api/sessions', (c) =>
    c.json(
      store.listSessions().map((s) => ({ ...withColor(s), pendingApprovals: store.pendingApprovals(s.id).length })),
    ),
  );

  app.get('/api/sessions/:id', (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s) return c.json({ error: 'not found' }, 404);
    return c.json({
      session: withColor(s),
      events: store.recentEvents(s.id),
      approvals: store.pendingApprovals(s.id),
      prs: store.prsForSession(s.id).map(prView),
      branches: store.branchesFor(s.id),
      cards: store.cardsForSession(s.id).map(cardView),
    });
  });

  const prView = (pr: PrRow) => {
    const checks = store.checksFor(pr.repo, pr.head_sha);
    const s = pr.session_id ? store.getSession(pr.session_id) : undefined;
    return {
      ...pr,
      ci: ciState(checks),
      checks,
      session: s ? { id: s.id, title: s.title, cwd: s.cwd, colorInfo: colorFor(s.color) } : null,
    };
  };

  const cardView = (card: CardRow) => {
    const s = card.session_id ? store.getSession(card.session_id) : undefined;
    const state = store.linearStates(card.team_key).find((st) => st.id === card.state_id);
    return {
      ...card,
      /** Workflow order of the status within its team (Backlog low, In Review high). */
      state_position: state?.position ?? null,
      /** Assigned to me, or being worked on in one of my Claude workflows. */
      mine: isMine(store, card),
      labels: JSON.parse(card.labels) as string[],
      session: s ? { id: s.id, title: s.title, cwd: s.cwd, colorInfo: colorFor(s.color) } : null,
      attention: attention?.reasonsFor(card) ?? [],
    };
  };

  app.get('/api/prs', (c) => c.json(store.listPrs(c.req.query('state') === 'all' ? 'all' : 'open').map(prView)));

  // One PR with its description, files (diff), checks and comments, read from GitHub on demand.
  app.get('/api/prs/:owner/:name/:number', async (c) => {
    const pr = store.getPr(`${c.req.param('owner')}/${c.req.param('name')}`, Number(c.req.param('number')));
    if (!pr) return c.json({ error: 'not found' }, 404);
    const [detail, checks] = await Promise.allSettled([fetchDetail(pr), fetchChecks(pr)]);
    if (checks.status === 'fulfilled' && checks.value) store.replaceChecks(pr.repo, pr.head_sha, checks.value);
    if (detail.status === 'rejected') console.error(`[vcf] PR page ${pr.repo}#${pr.number}:`, detail.reason);
    return c.json({
      pr: prView(store.getPr(pr.repo, pr.number)!),
      detail: detail.status === 'fulfilled' ? detail.value : null,
      error: detail.status === 'rejected' ? String((detail.reason as Error)?.message ?? detail.reason) : null,
    });
  });

  // Merge from the web app. `sha` is the commit you saw pass CI; a newer push makes GitHub refuse.
  app.post('/api/prs/:owner/:name/:number/merge', async (c) => {
    if (!merger) return c.json({ error: 'merging is not available' }, 503);
    const body = await c.req.json<{ sha?: string }>().catch(() => ({}) as { sha?: string });
    if (!body.sha || !/^[0-9a-f]{7,40}$/i.test(body.sha)) return c.json({ error: 'sha is required' }, 400);
    const r = await merger.merge(`${c.req.param('owner')}/${c.req.param('name')}`, Number(c.req.param('number')), body.sha, 'web app');
    return r.ok ? c.json(r) : c.json({ error: r.reason }, 409);
  });

  // Move a PR to another workflow, or detach it (sessionId: null).
  app.put('/api/prs/:owner/:name/:number', async (c) => {
    const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
    const number = Number(c.req.param('number'));
    const body = await c.req.json<{ sessionId?: string | null }>().catch(() => ({}) as { sessionId?: string | null });
    if (!('sessionId' in body) || (body.sessionId !== null && typeof body.sessionId !== 'string')) {
      return c.json({ error: 'sessionId must be a session id or null' }, 400);
    }
    const sessionId = body.sessionId ?? null;
    if (sessionId && !store.getSession(sessionId)) return c.json({ error: 'no such session' }, 404);
    const before = store.getPr(repo, number);
    if (!before || !store.setPrSession(repo, number, sessionId)) return c.json({ error: 'no such PR' }, 404);
    if (sessionId) store.addEvent(sessionId, 'PullRequest', `${repo}#${number} moved here: ${before.title}`);
    if (sessionId) void cards?.onPrLinked(before).catch((err) => console.error('[vcf] card link:', err));
    return c.json(prView(store.getPr(repo, number)!));
  });

  // Linear cards (open ones by default), with their workflow's color.
  app.get('/api/cards', (c) => c.json(store.listCards({ open: c.req.query('state') !== 'all' }).map(cardView)));

  // One card with its comments, history and linked PRs. Re-read from Linear first if our copy is
  // more than 30 s old (webhooks keep it fresh; this covers a missed one), but never wait long.
  app.get('/api/cards/:identifier', async (c) => {
    let card = store.getCardByIdentifier(c.req.param('identifier'));
    if (!card) return c.json({ error: 'not found' }, 404);
    if (linear && Date.now() - Date.parse(card.synced_at) > 30_000) {
      const refresh = linear.sync.refreshIssue(card.id).catch((err) => console.error(`[vcf] card ${card!.identifier} refresh:`, err instanceof Error ? err.message : err));
      await Promise.race([refresh, new Promise((r) => setTimeout(r, 3000))]);
      card = store.getCard(card.id);
      if (!card) return c.json({ error: 'not found' }, 404);
    }
    const id = card.identifier;
    const prs = store
      .prsNaming(id)
      .concat(card.branch_name ? store.prsNaming(card.branch_name).filter((p) => p.head_ref.toLowerCase() === card!.branch_name!.toLowerCase()) : [])
      .filter((p, i, all) => all.findIndex((q) => q.repo === p.repo && q.number === p.number) === i)
      .filter((p) => names(`${p.title} ${p.head_ref}`, id) || p.head_ref.toLowerCase() === card!.branch_name?.toLowerCase());
    return c.json({ card: cardView(card), events: store.cardEvents(card.id), comments: store.cardComments(card.id), prs: prs.map(prView) });
  });

  // Move a card to another workflow, or detach it (sessionId: null).
  app.put('/api/cards/:identifier', async (c) => {
    const body = await c.req.json<{ sessionId?: string | null }>().catch(() => ({}) as { sessionId?: string | null });
    if (!('sessionId' in body) || (body.sessionId !== null && typeof body.sessionId !== 'string')) {
      return c.json({ error: 'sessionId must be a session id or null' }, 400);
    }
    const sessionId = body.sessionId ?? null;
    if (sessionId && !store.getSession(sessionId)) return c.json({ error: 'no such session' }, 404);
    const card = store.getCardByIdentifier(c.req.param('identifier'));
    if (!card) return c.json({ error: 'no such card' }, 404);
    if (cards) await cards.setByHand(card, sessionId);
    else store.setCardSession(card.id, sessionId, true);
    return c.json(cardView(store.getCard(card.id)!));
  });

  // Settings: which Linear teams to watch, and how each one's changes arrive.
  app.get('/api/settings/linear', (c) => {
    if (!linear) return c.json({ enabled: false, teams: [] });
    return c.json({ enabled: true, teams: linear.sync.teamsInfo() });
  });

  app.put('/api/settings/linear', async (c) => {
    if (!linear) return c.json({ error: 'Linear is not set up (VCF_LINEAR_API_KEY)' }, 503);
    const body = await c.req.json<{ teams?: unknown }>().catch(() => ({}) as { teams?: unknown });
    if (!Array.isArray(body.teams) || !body.teams.every((k) => typeof k === 'string')) return c.json({ error: 'teams must be a list of team keys' }, 400);
    const keys = await linear.sync.setTeams(body.teams as string[]);
    console.log(`[vcf] linear  now watching ${keys.join(', ') || 'no teams'}; ${linear.sync.describe()}`);
    return c.json({ enabled: true, teams: linear.sync.teamsInfo() });
  });

  app.get('/api/approvals', (c) => c.json(store.pendingApprovals()));

  app.get('/api/approvals/:id', (c) => {
    const a = store.getApproval(c.req.param('id'));
    if (!a) return c.json({ error: 'not found' }, 404);
    const s = store.getSession(a.session_id);
    return c.json({ approval: a, session: s ? withColor(s) : null });
  });

  app.post('/api/approvals/:id', async (c) => {
    const body = await c.req.json<{ decision?: string }>().catch(() => ({}) as { decision?: string });
    if (body.decision !== 'allow' && body.decision !== 'deny') return c.json({ error: 'decision must be allow or deny' }, 400);
    const ok = await workflow.decide(c.req.param('id'), body.decision === 'allow' ? 'allowed' : 'denied', 'web app');
    return ok ? c.json({ ok: true }) : c.json({ error: 'already decided' }, 409);
  });

  // ---- Static web app, with SPA fallback ----
  app.get('*', async (c) => {
    const urlPath = decodeURIComponent(new URL(c.req.url).pathname);
    const root = normalize(config.webDist + sep);
    let file = normalize(join(root, urlPath));
    if (!file.startsWith(root)) return c.text('not found', 404);
    if (!extname(file)) file = join(root, 'index.html');
    try {
      const data = await readFile(file);
      const type = mime[extname(file)] ?? 'application/octet-stream';
      return c.body(data, 200, {
        'Content-Type': type,
        'Cache-Control': file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
    } catch {
      if (extname(urlPath)) return c.text('not found', 404);
      return c.text('Web app not built. Run: npm run build', 503);
    }
  });

  return app;
}
