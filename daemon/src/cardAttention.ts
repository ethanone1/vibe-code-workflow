import { alertsOn, cardPath, isMine, type AlertStates } from './cardAlerts.ts';
import { colorFor } from './colors.ts';
import type { AttentionRow, CardRow, SessionRow, Store } from './db.ts';
import type { CardChange } from './linear.ts';
import * as slack from './slack.ts';

type Msg = Omit<slack.SlackMessage, 'color' | 'threadTs' | 'broadcast'>;

const NO_SESSION_COLOR = '#64748B';
/** Comments and label changes older than this are history we're catching up on, not news. */
const FRESH_MS = 2 * 3600_000;

export type Reason = 'mention' | 'label' | 'stale' | 'claude';

export const reasonLabel: Record<Reason, string> = {
  mention: 'Mentioned you',
  label: 'Needs your input',
  stale: 'No activity',
  claude: 'Claude is waiting',
};

export interface CardAttentionDeps {
  store: Store;
  postInSession: (s: SessionRow, msg: Msg) => Promise<string>;
  post: (msg: slack.SlackMessage) => Promise<string>;
  update: (ts: string, msg: Omit<slack.SlackMessage, 'threadTs' | 'broadcast'>) => Promise<void>;
  /** Statuses that count as being worked on ("In Progress"), per team. */
  working: AlertStates;
  /** The label that asks for my input. */
  needsInputLabel: string;
  staleHours: number;
  now?: () => number;
}

/** True if a comment mentions me: @handle, my profile link, or Linear's mention tag for my id. */
export function mentionsMe(body: string, me: { id?: string | null; handle?: string | null; url?: string | null }) {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (me.handle && new RegExp(`(^|[^\\w.@-])@${esc(me.handle)}(?![\\w-])`, 'i').test(body)) return true;
  if (me.url && body.toLowerCase().includes(me.url.toLowerCase())) return true;
  if (me.id && body.includes(me.id)) return true;
  return false;
}

export function createCardAttention(deps: CardAttentionDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const fresh = (at: string) => now() - Date.parse(at) < FRESH_MS;
  const label = deps.needsInputLabel.toLowerCase();
  const chains = new Map<string, Promise<unknown>>();

  const working = (card: CardRow) => alertsOn(deps.working, card.team_key, card.state_name);
  const me = () => ({
    id: store.getMeta('linear_viewer_id'),
    handle: store.getMeta('linear_viewer_handle'),
    url: store.getMeta('linear_viewer_url'),
  });
  const sessionOf = (card: CardRow) => (card.session_id ? store.getSession(card.session_id) : undefined);
  const hasLabel = (card: CardRow) => (JSON.parse(card.labels) as string[]).some((l) => l.toLowerCase() === label);

  /** The last time anything happened on the card, its comments, or the workflow and PRs working on it. */
  function lastActivity(card: CardRow) {
    const times = [card.updated_at];
    const ev = store.cardEvents(card.id, 1)[0];
    if (ev) times.push(ev.at);
    const comments = store.cardComments(card.id);
    if (comments.length) times.push(comments[comments.length - 1].created_at);
    const s = sessionOf(card);
    if (s) {
      times.push(s.updated_at);
      for (const pr of store.prsForSession(s.id)) times.push(pr.updated_at);
    }
    return times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  }

  /** Why a card needs me now. Stored reasons, plus "Claude is waiting" from the linked session. */
  function reasonsFor(card: CardRow): { reason: Reason; detail: string | null; since: string }[] {
    const out = store.openAttentionFor(card.id).map((a) => ({ reason: a.reason as Reason, detail: a.detail, since: a.opened_at }));
    const s = sessionOf(card);
    if (s && working(card) && (s.status === 'waiting' || s.status === 'needs_approval')) {
      out.push({ reason: 'claude', detail: s.status === 'needs_approval' ? 'An approval is waiting' : 'Turn done', since: s.updated_at });
    }
    return out;
  }

  const colorFor_ = (s?: SessionRow) => (s ? colorFor(s.color).hex : NO_SESSION_COLOR);

  async function raise(card: CardRow, a: AttentionRow, actor: string | null) {
    const s = sessionOf(card);
    const msg = alertMessage(card, a, actor, s);
    let ts: string | null = null;
    try {
      ts = s ? await deps.postInSession(s, msg) : await deps.post({ ...msg, color: colorFor_(s) });
    } catch (err) {
      console.error(`[vcf] card ${card.identifier} attention:`, err instanceof Error ? err.message : err);
    }
    // Counted from after the post, so the post itself (it may start the workflow's thread) isn't "activity".
    store.setAttentionSent(a.id, ts);
    if (s) store.addEvent(s.id, 'LinearCard', `${card.identifier} needs you: ${reasonLabel[a.reason as Reason]}`);
  }

  async function resolve(card: CardRow, a: AttentionRow, why: string) {
    store.resolveAttention(a.id, why);
    if (a.slack_ts) {
      await deps.update(a.slack_ts, { ...resolvedMessage(card, a, why), color: colorFor_(sessionOf(card)) }).catch((err) =>
        console.error(`[vcf] card ${card.identifier} resolve:`, err instanceof Error ? err.message : err),
      );
    }
  }

  /** Closes reasons that went away: I replied, the label came off, something happened, or the card left In Progress. */
  async function settle(card: CardRow) {
    const open = store.openAttentionFor(card.id);
    if (!open.length) return;
    if (!working(card)) {
      for (const a of open) await resolve(card, a, `moved to ${card.state_name}`);
      return;
    }
    const myId = me().id;
    const activity = lastActivity(card);
    for (const a of open) {
      if (a.reason === 'mention') {
        const replied = store.cardComments(card.id).some((c) => c.user_id === myId && c.created_at > a.opened_at);
        if (replied) await resolve(card, a, 'you replied');
      } else if (a.reason === 'label') {
        if (!hasLabel(card)) await resolve(card, a, `${deps.needsInputLabel} removed`);
      } else if (a.reason === 'stale') {
        if (Date.parse(activity) > Date.parse(a.opened_at)) await resolve(card, a, 'activity again');
      }
    }
  }

  async function handle(ch: CardChange) {
    const card = store.getCard(ch.card.id);
    if (!card) return;
    if (working(card)) {
      const m = me();
      for (const c of ch.newComments) {
        if (c.user_id === m.id || !fresh(c.created_at) || !mentionsMe(c.body, m)) continue;
        const snippet = slack.truncate(c.body.replace(/\s+/g, ' ').trim(), 300);
        const a = store.openAttention({ card_id: card.id, reason: 'mention', key: c.id, detail: `${c.user_name ?? 'Someone'}: ${snippet}` });
        if (a) await raise(card, a, c.user_name);
      }
      // The label and "no activity" are about my cards; a mention is about me, whoever's card it is.
      for (const e of isMine(store, card) ? ch.newEvents : []) {
        if (e.kind !== 'label_added' || (e.to_state ?? '').toLowerCase() !== label || !fresh(e.at) || !hasLabel(card)) continue;
        const a = store.openAttention({ card_id: card.id, reason: 'label', key: e.id, detail: e.actor_name ? `added by ${e.actor_name}` : null });
        if (a) await raise(card, a, e.actor_name);
      }
    }
    await settle(card);
  }

  const serial = (cardId: string, fn: () => Promise<void>) => {
    const next = (chains.get(cardId) ?? Promise.resolve()).then(fn).catch((err) => console.error('[vcf] card attention:', err instanceof Error ? err.message : err));
    chains.set(cardId, next);
    return next;
  };

  /** After the sync stored a change (and the card was linked and status-alerted). */
  function onCardChange(ch: CardChange) {
    if (ch.quiet) return Promise.resolve();
    return serial(ch.card.id, () => handle(ch));
  }

  /** Every few minutes: open "no activity" for quiet In Progress cards, and settle everything open. */
  async function sweep() {
    const limit = deps.staleHours * 3600_000;
    const cards = new Map(store.listCards({ open: true }).map((c) => [c.id, c]));
    for (const a of store.allOpenAttention()) if (!cards.has(a.card_id)) {
      const c = store.getCard(a.card_id);
      if (c) cards.set(c.id, c);
      else store.resolveAttention(a.id, 'card deleted');
    }
    for (const card of cards.values()) {
      await serial(card.id, async () => {
        const c = store.getCard(card.id);
        if (!c) return;
        await settle(c);
        if (!working(c) || !isMine(store, c)) return;
        const since = lastActivity(c);
        if (now() - Date.parse(since) < limit) return;
        if (store.openAttentionFor(c.id).some((a) => a.reason === 'stale')) return;
        const hours = Math.floor((now() - Date.parse(since)) / 3600_000);
        // Keyed by the quiet-since time: once per quiet stretch, however many sweeps see it.
        const a = store.openAttention({ card_id: c.id, reason: 'stale', key: since, detail: `Nothing for ${hours}h (since ${since.slice(0, 16).replace('T', ' ')} UTC)` });
        if (a) await raise(c, a, null);
      });
    }
  }

  /** In Progress cards linked to a session, for its "turn done" and approval messages. */
  const workingCardsFor = (sessionId: string) => store.cardsForSession(sessionId).filter(working);

  return { onCardChange, sweep, reasonsFor, workingCardsFor, lastActivity };
}

export type CardAttention = ReturnType<typeof createCardAttention>;

const cardLink = (card: CardRow) => `<${card.url}|${slack.esc(card.identifier)} ${slack.esc(slack.truncate(card.title, 150))}>`;

export function alertMessage(card: CardRow, a: Pick<AttentionRow, 'reason' | 'detail'>, actor: string | null, session?: SessionRow): Msg {
  const tag = session ? colorFor(session.color).emoji : '📋';
  const head =
    a.reason === 'mention'
      ? `💬 *${slack.esc(actor ?? 'Someone')} mentioned you*`
      : a.reason === 'label'
        ? `🙋 *Needs your input*`
        : `💤 *No activity*`;
  const body =
    a.reason === 'mention' && a.detail ? `\n>${slack.esc(a.detail.replace(/^[^:]*:\s*/, ''))}` : a.detail ? `\n${slack.esc(a.detail)}` : '';
  return {
    text: `${tag} ${card.identifier} needs you: ${reasonLabel[a.reason as Reason]} (${card.title})`,
    blocks: [
      slack.section(`${head} on ${cardLink(card)}${body}`),
      slack.context(`${slack.esc(card.state_name)} · ${slack.esc(card.team_key)}${card.assignee_name ? ` · ${slack.esc(card.assignee_name)}` : ''}`),
      slack.actions(
        slack.button('Open', { actionId: 'open', url: slack.appLink(cardPath(card)), style: 'primary' }),
        slack.button('Linear', { actionId: 'open_linear', url: card.url }),
      ),
    ],
  };
}

export function resolvedMessage(card: CardRow, a: Pick<AttentionRow, 'reason'>, why: string): Msg {
  return {
    text: `✓ ${card.identifier}: ${reasonLabel[a.reason as Reason]}, resolved (${why})`,
    blocks: [slack.context(`✓ ${reasonLabel[a.reason as Reason]} · ${cardLink(card)} · resolved: ${slack.esc(why)}`)],
  };
}
