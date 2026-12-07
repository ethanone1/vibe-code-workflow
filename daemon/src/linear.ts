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

const STATE_FIELDS = `id key name states { nodes { id name type position } }`;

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
  /** Team keys to watch. Empty = every team I'm a member of. */
  teams: string[];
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

  /** Learns who "me" is and which teams to watch, with their statuses. */
  async function init() {
    const { viewer } = await gql<{ viewer: { id: string; name: string; displayName: string; url: string; teams: { nodes: LinearTeam[] } } }>(
      `query { viewer { id name displayName url teams { nodes { ${STATE_FIELDS} } } } }`,
    );
    store.setMeta('linear_viewer_id', viewer.id);
    store.setMeta('linear_viewer_name', viewer.name);
    // For spotting @mentions of me in comments.
    store.setMeta('linear_viewer_handle', viewer.displayName ?? '');
    store.setMeta('linear_viewer_url', viewer.url ?? '');
    let teams = viewer.teams.nodes;
    if (deps.teams.length) {
      const wanted = deps.teams.map((k) => k.toUpperCase());
      const r = await gql<{ teams: { nodes: LinearTeam[] } }>(`query ($keys: [String!]) { teams(filter: { key: { in: $keys } }) { nodes { ${STATE_FIELDS} } } }`, {
        keys: wanted,
      });
      teams = r.teams.nodes;
      const missing = wanted.filter((k) => !teams.some((t) => t.key === k));
      if (missing.length) log(`can't see team(s) ${missing.join(', ')} with this API key`);
    }
    for (const t of teams) {
      store.replaceLinearStates(
        t.id,
        t.key,
        t.states.nodes.map((s) => ({ id: s.id, name: s.name, type: s.type, position: s.position })),
      );
    }
    teamIds = new Set(teams.map((t) => t.id));
    return { viewer: { id: viewer.id, name: viewer.name }, teams: teams.map((t) => t.key) };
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

  /** First start: copy every open card in my teams, quietly (no alerts for old news). */
  function backfill() {
    return serial(async () => {
      if (store.getMeta('linear_backfilled')) return 0;
      const started = new Date().toISOString();
      const n = await eachIssue({ team: { id: { in: [...teamIds] } }, state: { type: { nin: ['completed', 'canceled'] } } }, (i) => apply(i, true));
      store.setMeta('linear_cursor', started);
      store.setMeta('linear_backfilled', started);
      log(`backfilled ${n} open card(s)`);
      return n;
    });
  }

  /** Picks up every card changed since the last poll. Used alone when there's no webhook, and as a catch-up when there is. */
  function poll() {
    return serial(async () => {
      if (!teamIds.size) return 0;
      const since = store.getMeta('linear_cursor') ?? new Date(Date.now() - 86_400_000).toISOString();
      let newest = since;
      const n = await eachIssue({ team: { id: { in: [...teamIds] } }, updatedAt: { gt: since } }, (i) => {
        apply(i, false);
        if (i.updatedAt > newest) newest = i.updatedAt;
      });
      store.setMeta('linear_cursor', newest);
      return n;
    });
  }

  return { init, refreshIssue, removeIssue, removeComment, backfill, poll, watches };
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
