import { colorFor } from './colors.ts';
import type { CardEventRow, CardRow, SessionRow, Store } from './db.ts';
import type { CardChange } from './linear.ts';
import * as slack from './slack.ts';

type Msg = Omit<slack.SlackMessage, 'color' | 'threadTs' | 'broadcast'>;

const NO_SESSION_COLOR = '#64748B';
/** A move older than this is history we're catching up on (e.g. after downtime), not an alert. */
const FRESH_MS = 2 * 3600_000;

/** Which status names alert, per team. Names are matched case-insensitively. */
export interface AlertStates {
  defaults: string[];
  teams: Record<string, string[]>;
}

/**
 * Reads `VCF_LINEAR_ALERT_STATES`: comma-separated status names for every team, plus per-team
 * overrides as `TEAM:Name|Other name`. Example: `Ready,In Review,M2C:Ready for QA|Review`.
 */
export function parseAlertStates(spec: string): AlertStates {
  const out: AlertStates = { defaults: [], teams: {} };
  for (const raw of spec.split(',')) {
    const token = raw.trim();
    if (!token) continue;
    const m = token.match(/^([A-Za-z0-9]+):(.*)$/);
    if (m) out.teams[m[1].toUpperCase()] = m[2].split('|').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else out.defaults.push(token.toLowerCase());
  }
  return out;
}

/** My card: assigned to me, or being worked on in one of my Claude workflows. Only these alert. */
export const isMine = (store: Store, card: Pick<CardRow, 'assignee_id' | 'session_id'>) => {
  const me = store.getMeta('linear_viewer_id');
  return Boolean(card.session_id) || Boolean(me && card.assignee_id === me);
};

export const alertsOn = (states: AlertStates, teamKey: string, stateName: string) =>
  (states.teams[teamKey.toUpperCase()] ?? states.defaults).includes(stateName.toLowerCase());

export interface CardAlertDeps {
  store: Store;
  /** Post into a workflow's thread, broadcast so it notifies. Returns the message ts. */
  postInSession: (s: SessionRow, msg: Msg) => Promise<string>;
  post: (msg: slack.SlackMessage) => Promise<string>;
  update: (ts: string, msg: Omit<slack.SlackMessage, 'threadTs' | 'broadcast'>) => Promise<void>;
  states: AlertStates;
  /** Alert on moves you made yourself. */
  ownMoves: boolean;
  now?: () => number;
}

/** The move that put a card where it is now. */
interface Move {
  from: string | null;
  to: string;
  actorId: string | null;
  actorName: string | null;
}

export function createCardAlerts(deps: CardAlertDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const chains = new Map<string, Promise<unknown>>();
  const fresh = (iso: string) => now() - Date.parse(iso) < FRESH_MS;

  /** What alerts: the card's latest status move, if it is news and into an alerting status. */
  function trigger(ch: CardChange, card: CardRow): Move | null {
    if (!alertsOn(deps.states, card.team_key, card.state_name)) return null;
    const moves = ch.newEvents.filter((e: CardEventRow) => e.kind === 'state');
    const last = moves[moves.length - 1];
    if (last) {
      if (!fresh(last.at) || last.to_state !== card.state_name) return null;
      return { from: last.from_state, to: card.state_name, actorId: last.actor_id, actorName: last.actor_name };
    }
    // Created straight into an alerting status: there is no move in the history.
    if (ch.created && fresh(card.created_at)) {
      return { from: null, to: card.state_name, actorId: ch.creator?.id ?? null, actorName: ch.creator?.name ?? null };
    }
    return null;
  }

  async function handle(ch: CardChange) {
    const card = store.getCard(ch.card.id);
    if (!card) return;
    const session = card.session_id ? store.getSession(card.session_id) : undefined;
    const color = session ? colorFor(session.color).hex : NO_SESSION_COLOR;
    const move = trigger(ch, card);
    const me = store.getMeta('linear_viewer_id');
    const mine = Boolean(move && me && move.actorId === me);

    if (move && isMine(store, card) && (!mine || deps.ownMoves)) {
      // A new alert notifies. Retire the older one first, so only one message is live per card.
      if (card.alert_ts && card.alert_state !== card.state_name) await deps.update(card.alert_ts, { ...movedOnMessage(card, card.alert_state), color }).catch(logErr(card));
      const msg = alertMessage(card, move, session);
      const ts = session ? await deps.postInSession(session, msg) : await deps.post({ ...msg, color });
      store.setCardAlert(card.id, ts, card.state_name);
      if (session) store.addEvent(session.id, 'LinearCard', `${card.identifier} moved to ${card.state_name}`);
      return;
    }
    // Any other status change edits the existing alert quietly.
    if (card.alert_ts && card.alert_state !== card.state_name) {
      await deps.update(card.alert_ts, { ...movedOnMessage(card, card.alert_state), color });
      store.setCardAlert(card.id, card.alert_ts, card.state_name);
    }
  }

  const logErr = (card: CardRow) => (err: unknown) => console.error(`[vcf] card ${card.identifier} alert:`, err instanceof Error ? err.message : err);

  /** Called after the sync stored a card change (and after the card was linked to its workflow). */
  function onCardChange(ch: CardChange) {
    if (ch.quiet) return Promise.resolve();
    const prev = chains.get(ch.card.id) ?? Promise.resolve();
    const next = prev.then(() => handle(ch)).catch(logErr(ch.card));
    chains.set(ch.card.id, next);
    return next;
  }

  return { onCardChange };
}

export type CardAlerts = ReturnType<typeof createCardAlerts>;

/** The card's page in the web app. */
export const cardPath = (card: Pick<CardRow, 'identifier'>) => `/cards/${encodeURIComponent(card.identifier)}`;

const cardLink = (card: CardRow) => `<${card.url}|${slack.esc(card.identifier)} ${slack.esc(slack.truncate(card.title, 150))}>`;

export function alertMessage(card: CardRow, move: Move, session?: SessionRow): Msg {
  const tag = session ? colorFor(session.color).emoji : '📋';
  const details = [
    move.from ? `${slack.esc(move.from)} → ${slack.esc(move.to)}` : `Created in ${slack.esc(move.to)}`,
    card.assignee_name ? `assigned to ${slack.esc(card.assignee_name)}` : 'unassigned',
    move.actorName ? `moved by ${slack.esc(move.actorName)}` : null,
    slack.esc(card.team_key),
  ].filter(Boolean);
  return {
    text: `${tag} ${card.identifier} is ${move.to}: ${card.title}`,
    blocks: [
      slack.section(`📋 *${slack.esc(move.to)}:* ${cardLink(card)}`),
      slack.context(details.join(' · ')),
      slack.actions(
        slack.button('Open', { actionId: 'open', url: slack.appLink(cardPath(card)), style: 'primary' }),
        slack.button('Linear', { actionId: 'open_linear', url: card.url }),
      ),
    ],
  };
}

/** What an alert turns into once the card has moved on. */
export function movedOnMessage(card: CardRow, was: string | null): Msg {
  const done = card.state_type === 'completed' ? '✅' : card.state_type === 'canceled' ? '⚪' : '↪';
  return {
    text: `${card.identifier} moved on to ${card.state_name}: ${card.title}`,
    blocks: [slack.context(`${done} ${cardLink(card)} · ${was ? `${slack.esc(was)} → ` : ''}${slack.esc(card.state_name)}`)],
  };
}
