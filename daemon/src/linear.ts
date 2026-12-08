import { createHmac, timingSafeEqual } from 'node:crypto';
import type { CardCommentRow, CardEventRow, CardRow, Store } from './db.ts';

// ---------------------------------------------------------------------------
// Webhook signature: hex HMAC-SHA256 of the raw body, plus a fresh timestamp.
// ---------------------------------------------------------------------------

export function verifyLinearSignature(
  rawBody: string | Buffer,
  signature: string | undefined,
  secret: string,
  webhookTimestampMs: unknown,
  nowMs = Date.now(),
) {
  if (!secret || !signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  // Replay protection: Linear puts the send time (ms) in the body.
  return typeof webhookTimestampMs === 'number' && Math.abs(nowMs - webhookTimestampMs) <= 60_000;
}

/**
 * A webhook signing secret and the teams its webhook covers: one team key, `public` (a webhook
 * for "All public teams"), or `*` (unknown, e.g. the old single VCF_LINEAR_WEBHOOK_SECRET).
 */
export interface WebhookSecret {
  scope: string;
  secret: string;
}

/** Reads `VCF_LINEAR_WEBHOOK_SECRETS=VCF:secret,M2C:secret,public:secret` plus the old single secret. */
export function parseWebhookSecrets(list: string | undefined, single: string | undefined): WebhookSecret[] {
  const out: WebhookSecret[] = [];
  for (const raw of (list ?? '').split(',')) {
    const i = raw.indexOf(':');
    if (i <= 0) continue;
    const scope = raw.slice(0, i).trim();
    const secret = raw.slice(i + 1).trim();
    if (scope && secret) out.push({ scope: scope.toLowerCase() === 'public' ? 'public' : scope.toUpperCase(), secret });
  }
  if (single?.trim()) out.push({ scope: '*', secret: single.trim() });
  return out;
}

/** Which named secret's webhook covers a team, if any. (A `*` secret names no team; see coverage.) */
export function webhookFor(secrets: WebhookSecret[], team: { key: string; private: boolean }) {
  return secrets.find((s) => s.scope === team.key.toUpperCase()) ?? (team.private ? undefined : secrets.find((s) => s.scope === 'public'));
}

/** The secret that signed this body, if any (each one checked with a timing-safe compare). */
export function matchWebhookSecret(rawBody: string | Buffer, signature: string | undefined, secrets: WebhookSecret[], webhookTimestampMs: unknown, nowMs = Date.now()) {
  return secrets.find((s) => verifyLinearSignature(rawBody, signature, s.secret, webhookTimestampMs, nowMs));
}

// ---------------------------------------------------------------------------
// GraphQL client (personal API key)
// ---------------------------------------------------------------------------

export type Gql = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export function linearGql(apiKey: string): Gql {
  return async <T>(query: string, variables?: Record<string, unknown>) => {
    const res = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      // Personal API keys go in the header as-is (OAuth tokens would use "Bearer").
      headers: { 'Content-Type': 'application/json', Authorization: apiKey, 'User-Agent': 'vibe-code-flow' },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] };
    if (!res.ok || json.errors?.length || !json.data) {
      throw new Error(`Linear ${res.status}: ${json.errors?.map((e) => e.message).join('; ') || res.statusText}`);
    }
    return json.data;
  };
}

// ---------------------------------------------------------------------------
// Shapes we read from Linear
// ---------------------------------------------------------------------------

const ISSUE_FIELDS = `
  id identifier title description url branchName priority createdAt updatedAt
  team { id key }
  state { id name type }
  assignee { id name }
  creator { id name }
  labels { nodes { name } }
  history(first: 50) { nodes { id createdAt actor { id name } fromState { name } toState { name } addedLabels { name } removedLabels { name } } }
  comments(first: 50) { nodes { id body createdAt user { id name } } }
`;

const STATE_FIELDS = `id key name private states(first: 50) { nodes { id name type position } }`;

type Named = { id: string; name: string } | null;

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  branchName: string | null;
  priority: number | null;
  createdAt: string;
  updatedAt: string;
  team: { id: string; key: string };
  state: { id: string; name: string; type: string };
  assignee: Named;
  creator: Named;
  labels: { nodes: { name: string }[] };
  history: {
    nodes: {
      id: string;
      createdAt: string;
      actor: Named;
      fromState: { name: string } | null;
      toState: { name: string } | null;
      addedLabels: { name: string }[] | null;
      removedLabels: { name: string }[] | null;
    }[];
  };
  comments: { nodes: { id: string; body: string; createdAt: string; user: Named }[] };
}

interface LinearTeam {
  id: string;
  key: string;
  name: string;
  private: boolean;
  states: { nodes: { id: string; name: string; type: string; position: number }[] };
}

/** What changed on a card in one sync, for alerts built on top (status moves, mentions, labels). */
export interface CardChange {
  card: CardRow;
  /** First time we see this card. */
  created: boolean;
  newEvents: CardEventRow[];
  newComments: CardCommentRow[];
  /** Backfill: history we're catching up on, not news. Alerts should ignore it. */
  quiet: boolean;
  /** Who created the card (for a card created straight into an alerting status). */
  creator: { id: string; name: string } | null;
}

/** Turns Linear's history entries into our card events (one per status change or label change). */
export function historyToEvents(issue: Pick<LinearIssue, 'id' | 'history'>): CardEventRow[] {
  const out: CardEventRow[] = [];
  for (const h of issue.history.nodes) {
    const base = { card_id: issue.id, actor_id: h.actor?.id ?? null, actor_name: h.actor?.name ?? null, at: h.createdAt };
    if (h.toState) out.push({ ...base, id: `${h.id}:state`, kind: 'state', from_state: h.fromState?.name ?? null, to_state: h.toState.name });
    for (const l of h.addedLabels ?? []) out.push({ ...base, id: `${h.id}:+${l.name}`, kind: 'label_added', from_state: null, to_state: l.name });
    for (const l of h.removedLabels ?? []) out.push({ ...base, id: `${h.id}:-${l.name}`, kind: 'label_removed', from_state: null, to_state: l.name });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

export interface LinearSyncDeps {
  store: Store;
  gql: Gql;
  /** Team keys to watch until you pick them in the web app's Settings. Empty = every team I'm a member of. */
  teams: string[];
  /** Webhook secrets, to know which teams only need a slow catch-up poll. */
  secrets?: WebhookSecret[];
  onChange?: (change: CardChange) => void;
  log?: (msg: string) => void;
}

export function createLinearSync(deps: LinearSyncDeps) {
  const { store, gql } = deps;
  const log = deps.log ?? ((m: string) => console.log(`[vcf] linear  ${m}`));
  let teamIds = new Set<string>();
  // Every Linear write to the store goes through one queue, so webhooks and polls can't interleave.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>) => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  /** Every team the API key can see (for Settings), and the ones we watch. */
  let visible: LinearTeam[] = [];
  let watched: LinearTeam[] = [];
  const secrets = deps.secrets ?? [];
  /** When each watched team was last polled (ms), for the per-team poll interval. */
  const lastPolled = new Map<string, number>();

  /** The team keys to watch: chosen in Settings, else VCF_LINEAR_TEAMS, else every team I'm in. */
  function chosenKeys(memberKeys: string[]) {
    const saved = store.getMeta('linear_teams');
    if (saved) return JSON.parse(saved) as string[];
    return deps.teams.length ? deps.teams.map((k) => k.toUpperCase()) : memberKeys;
  }

  function watch(keys: string[]) {
    watched = visible.filter((t) => keys.includes(t.key));
    const missing = keys.filter((k) => !visible.some((t) => t.key === k));
    if (missing.length) log(`can't see team(s) ${missing.join(', ')} with this API key (give the key access to them in Linear)`);
    for (const t of watched) {
      store.replaceLinearStates(t.id, t.key, t.states.nodes.map((st) => ({ id: st.id, name: st.name, type: st.type, position: st.position })));
    }
    teamIds = new Set(watched.map((t) => t.id));
  }

  /** Learns who "me" is, the teams the key can see, and which of them to watch, with their statuses. */
  async function init() {
    const { viewer, teams } = await gql<{
      viewer: { id: string; name: string; displayName: string; url: string; teams: { nodes: { key: string }[] } };
      teams: { nodes: LinearTeam[] };
    }>(`query { viewer { id name displayName url teams { nodes { key } } } teams(first: 100) { nodes { ${STATE_FIELDS} } } }`);
    store.setMeta('linear_viewer_id', viewer.id);
    store.setMeta('linear_viewer_name', viewer.name);
    // For spotting @mentions of me in comments.
    store.setMeta('linear_viewer_handle', viewer.displayName ?? '');
    store.setMeta('linear_viewer_url', viewer.url ?? '');
    visible = teams.nodes;
    watch(chosenKeys(viewer.teams.nodes.map((t) => t.key)));
    migrateCursor();
    return { viewer: { id: viewer.id, name: viewer.name }, teams: watched.map((t) => t.key) };
  }

  /** Before per-team cursors there was one cursor for all teams; teams with cards keep it. */
  function migrateCursor() {
    const old = store.getMeta('linear_cursor');
    if (!old || !store.getMeta('linear_backfilled')) return;
    for (const t of watched) {
      if (store.getMeta(`linear_cursor:${t.id}`) || !store.listCards({ open: false }).some((c) => c.team_id === t.id)) continue;
      store.setMeta(`linear_cursor:${t.id}`, old);
      store.setMeta(`linear_backfilled:${t.id}`, store.getMeta('linear_backfilled')!);
    }
  }

  /**
   * Webhook coverage per team: the secret's scope, or null when the team is only polled. The old
   * single secret names no team, so it counts only for a team it delivered for in the last day.
   */
  const coverage = (t: Pick<LinearTeam, 'id' | 'key' | 'private'>) => {
    const named = webhookFor(secrets, t)?.scope;
    if (named) return named;
    const last = store.getMeta(`linear_delivery:${t.id}`);
    return secrets.some((s) => s.scope === '*') && last && Date.now() - Date.parse(last) < 86_400_000 ? '*' : null;
  };

  /** For Settings: every visible team, whether we watch it, and how its changes arrive. */
  function teamsInfo() {
    return visible.map((t) => ({
      id: t.id,
      key: t.key,
      name: t.name,
      private: t.private,
      watched: teamIds.has(t.id),
      webhook: coverage(t),
      lastDelivery: store.getMeta(`linear_delivery:${t.id}`),
      lastPoll: lastPolled.has(t.id) ? new Date(lastPolled.get(t.id)!).toISOString() : null,
    }));
  }

  /** Change the watched teams from Settings: new ones are copied in quietly, dropped ones forgotten. */
  function setTeams(keys: string[]) {
    return serial(async () => {
      const wanted = [...new Set(keys.map((k) => k.toUpperCase()))].filter((k) => visible.some((t) => t.key === k));
      const before = new Set(teamIds);
      store.setMeta('linear_teams', JSON.stringify(wanted));
      watch(wanted);
      for (const id of before) {
        if (teamIds.has(id)) continue;
        const n = store.deleteTeamCards(id);
        store.setMeta(`linear_backfilled:${id}`, '');
        store.setMeta(`linear_cursor:${id}`, '');
        lastPolled.delete(id);
        log(`stopped watching ${id}: forgot ${n} card(s)`);
      }
      return watched.map((t) => t.key);
    }).then(async (k) => {
      await backfill();
      return k;
    });
  }

  const watches = (teamId: string | undefined) => Boolean(teamId && teamIds.has(teamId));

  function apply(issue: LinearIssue, quiet: boolean) {
    if (!watches(issue.team.id)) return;
    const before = store.getCard(issue.id);
    store.upsertCard({
      id: issue.id,
      identifier: issue.identifier,
      team_id: issue.team.id,
      team_key: issue.team.key,
      title: issue.title,
      description: issue.description,
      url: issue.url,
      state_id: issue.state.id,
      state_name: issue.state.name,
      state_type: issue.state.type,
      assignee_id: issue.assignee?.id ?? null,
      assignee_name: issue.assignee?.name ?? null,
      labels: JSON.stringify(issue.labels.nodes.map((l) => l.name)),
      branch_name: issue.branchName,
      priority: issue.priority,
      created_at: issue.createdAt,
      updated_at: issue.updatedAt,
    });
    const newEvents = historyToEvents(issue).filter((e) => store.addCardEvent(e));
    const newComments: CardCommentRow[] = [];
    for (const c of issue.comments.nodes) {
      const row = { id: c.id, card_id: issue.id, user_id: c.user?.id ?? null, user_name: c.user?.name ?? null, body: c.body, created_at: c.createdAt };
      if (store.upsertCardComment(row)) newComments.push(row);
    }
    const card = store.getCard(issue.id)!;
    if (deps.onChange && (!before || newEvents.length || newComments.length || before.updated_at !== card.updated_at)) {
      deps.onChange({ card, created: !before, newEvents, newComments, quiet, creator: issue.creator ?? null });
    }
  }

  /** Re-reads one card from Linear (after a webhook said it, or one of its comments, changed). */
  function refreshIssue(id: string) {
    return serial(async () => {
      const r = await gql<{ issue: LinearIssue | null }>(`query ($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id });
      if (r.issue) apply(r.issue, false);
      else store.deleteCard(id);
    });
  }

  function removeIssue(id: string) {
    return serial(async () => store.deleteCard(id));
  }

  function removeComment(id: string) {
    return serial(async () => store.deleteCardComment(id));
  }

  async function eachIssue(filter: Record<string, unknown>, fn: (i: LinearIssue) => void) {
    let after: string | null = null;
    let n = 0;
    for (let page = 0; page < 40; page++) {
      const r: { issues: { nodes: LinearIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await gql(
        `query ($filter: IssueFilter, $after: String) { issues(filter: $filter, first: 25, after: $after) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { filter, after },
      );
      for (const i of r.issues.nodes) fn(i);
      n += r.issues.nodes.length;
      if (!r.issues.pageInfo.hasNextPage) break;
      after = r.issues.pageInfo.endCursor;
    }
    return n;
  }

  /** First time we watch a team: copy its open cards quietly (no alerts for old news). */
  function backfill() {
    return serial(async () => {
      let total = 0;
      for (const t of watched) {
        if (store.getMeta(`linear_backfilled:${t.id}`)) continue;
        const started = new Date().toISOString();
        const n = await eachIssue({ team: { id: { eq: t.id } }, state: { type: { nin: ['completed', 'canceled'] } } }, (i) => apply(i, true));
        store.setMeta(`linear_cursor:${t.id}`, started);
        store.setMeta(`linear_backfilled:${t.id}`, started);
        lastPolled.set(t.id, Date.now());
        log(`backfilled ${n} open card(s) from ${t.key}`);
        total += n;
      }
      return total;
    });
  }

  /** Picks up every card changed since a team's last poll. */
  function pollTeam(t: LinearTeam) {
    return serial(async () => {
      const since = store.getMeta(`linear_cursor:${t.id}`) || new Date(Date.now() - 86_400_000).toISOString();
      let newest = since;
      const n = await eachIssue({ team: { id: { eq: t.id } }, updatedAt: { gt: since } }, (i) => {
        apply(i, false);
        if (i.updatedAt > newest) newest = i.updatedAt;
      });
      store.setMeta(`linear_cursor:${t.id}`, newest);
      lastPolled.set(t.id, Date.now());
      return n;
    });
  }

  /**
   * Polls each watched team that is due: every 60 s for a team no webhook covers, every 10 min
   * (a catch-up for missed deliveries) for one that is. Call it every minute; `all` polls every team now.
   */
  async function poll(all = false) {
    let n = 0;
    for (const t of watched) {
      const every = coverage(t) ? 600_000 : 60_000;
      if (!all && Date.now() - (lastPolled.get(t.id) ?? 0) < every - 5_000) continue;
      n += await pollTeam(t);
    }
    return n;
  }

  /** A webhook delivery arrived for a team (shown in Settings). */
  function noteDelivery(teamId: string | undefined) {
    if (teamId && teamIds.has(teamId)) store.setMeta(`linear_delivery:${teamId}`, new Date().toISOString());
  }

  /** For the startup log: which teams get webhooks, and which are polled every minute. */
  function describe() {
    const hooked = watched.filter((t) => coverage(t)).map((t) => `${t.key} (${coverage(t) === 'public' ? 'public-teams webhook' : coverage(t) === '*' ? 'webhook' : 'own webhook'})`);
    const polled = watched.filter((t) => !coverage(t)).map((t) => t.key);
    return `${hooked.length ? `webhooks: ${hooked.join(', ')}` : 'no webhooks'}; ${polled.length ? `polled every 60s: ${polled.join(', ')}` : 'catch-up poll every 10 min'}`;
  }

  return { init, refreshIssue, removeIssue, removeComment, backfill, poll, watches, setTeams, teamsInfo, noteDelivery, describe };
}

export type LinearSync = ReturnType<typeof createLinearSync>;

/** The webhook body, as much of it as we use. */
export interface LinearWebhook {
  action: 'create' | 'update' | 'remove' | string;
  type: string;
  data: { id: string; issueId?: string; teamId?: string; team?: { id: string } };
  webhookTimestamp?: number;
}

/** Routes one webhook to the sync. Returns a short summary for the log. */
export function handleLinearWebhook(sync: LinearSync, p: LinearWebhook): string {
  if (p.type === 'Issue') {
    const teamId = p.data.teamId ?? p.data.team?.id;
    sync.noteDelivery(teamId);
    if (teamId && !sync.watches(teamId)) return `Issue ${p.action}: other team, ignored`;
    if (p.action === 'remove') void sync.removeIssue(p.data.id);
    else void sync.refreshIssue(p.data.id).catch((err) => console.error('[vcf] linear refresh:', err instanceof Error ? err.message : err));
    return `Issue ${p.action} ${p.data.id}`;
  }
  if (p.type === 'Comment' && p.data.issueId) {
    if (p.action === 'remove') void sync.removeComment(p.data.id);
    else void sync.refreshIssue(p.data.issueId).catch((err) => console.error('[vcf] linear refresh:', err instanceof Error ? err.message : err));
    return `Comment ${p.action} on ${p.data.issueId}`;
  }
  return `${p.type} ${p.action}: ignored`;
}
