import { colorFor } from './colors.ts';
import type { CardRow, Mention, PrRow, SessionRow, Store } from './db.ts';
import * as slack from './slack.ts';

type Msg = Omit<slack.SlackMessage, 'color' | 'threadTs' | 'broadcast'>;

export interface CardLinkDeps {
  store: Store;
  /** A quiet reply in the workflow's Slack thread (no channel broadcast). Returns the message ts. */
  noteInSession?: (s: SessionRow, msg: Msg) => Promise<string>;
}

/** Why a card belongs to a session, strongest first. */
export type LinkReason = 'linear branch' | 'branch name' | 'prompt' | 'pull request';

/** Card identifiers (like VCF-9) in some text, upper-cased, without repeats. */
export function identifiersIn(text: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const m of (text ?? '').matchAll(/(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9}-\d{1,6})(?!\d)/g)) out.add(m[1].toUpperCase());
  return [...out];
}

/** True if `text` names the card itself, not a longer one (VCF-9 is not in VCF-90 or XVCF-9). */
export function names(text: string, identifier: string) {
  const id = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9])${id}(?!\\d)`, 'i').test(text);
}

export function createCardLinker(deps: CardLinkDeps) {
  const { store } = deps;

  /** The session a card belongs to: the strongest signal wins, then the most recent session. */
  function bestSession(card: CardRow): { sessionId: string; reason: LinkReason } | null {
    if (card.branch_name) {
      const m = store.latestSessionOnBranch(card.branch_name);
      if (m) return { sessionId: m.session_id, reason: 'linear branch' };
    }
    const first = (rows: Mention[]) => rows.find((r) => names(r.text, card.identifier));
    const steps: [Parameters<Store['mentions']>[0], LinkReason][] = [
      ['branch', 'branch name'],
      ['prompt', 'prompt'],
      ['pr', 'pull request'],
    ];
    for (const [where, reason] of steps) {
      const m = first(store.mentions(where, card.identifier));
      if (m) return { sessionId: m.session_id, reason };
    }
    return null;
  }

  function noteMessage(card: CardRow, s: SessionRow, why: string): Msg {
    const labels = (JSON.parse(card.labels) as string[]).map((l) => `\`${slack.esc(l)}\``).join(' ');
    return {
      text: `${colorFor(s.color).emoji} Linear ${card.identifier}: ${card.title}`,
      blocks: [
        slack.section(`📋 *<${card.url}|${slack.esc(card.identifier)}>* ${slack.esc(slack.truncate(card.title, 200))}`),
        slack.context(`${slack.esc(card.state_name)}${labels ? ` · ${labels}` : ''} · ${slack.esc(why)}`),
      ],
    };
  }

  /** Records the link in the session's activity log and, unless quiet, notes it in its Slack thread. */
  async function announce(card: CardRow, sessionId: string, why: string, quiet: boolean) {
    store.addEvent(sessionId, 'LinearCard', `${card.identifier} ${why}: ${card.title}`);
    const s = store.getSession(sessionId);
    const open = card.state_type !== 'completed' && card.state_type !== 'canceled';
    if (quiet || !s || s.status === 'ended' || !open || !deps.noteInSession) return;
    try {
      const ts = await deps.noteInSession(s, noteMessage(card, s, why));
      store.setCardSlackTs(card.id, ts);
    } catch (err) {
      console.error(`[vcf] card ${card.identifier} note:`, err instanceof Error ? err.message : err);
    }
  }

  /**
   * Attaches a card to the session working on it. A card you placed by hand stays put, and a card
   * with no signal keeps whatever link it had. Returns true if the card moved.
   */
  async function relink(given: CardRow, quiet = false) {
    // Read it fresh: everything up to setCardSession is synchronous, so two triggers can't both link it.
    const card = store.getCard(given.id);
    if (!card || card.link_manual) return false;
    const best = bestSession(card);
    if (!best || best.sessionId === card.session_id) return false;
    store.setCardSession(card.id, best.sessionId, false);
    await announce(store.getCard(card.id)!, best.sessionId, `linked (${best.reason})`, quiet);
    return true;
  }

  const relinkAll = async (cards: (CardRow | undefined)[], quiet = false) => {
    let n = 0;
    for (const c of cards) if (c && (await relink(c, quiet))) n++;
    return n;
  };
  const byIdentifiers = (text: string | null | undefined) => identifiersIn(text).map((id) => store.getCardByIdentifier(id));

  return {
    bestSession,
    relink,
    /** Every stored card, e.g. at startup. */
    relinkEverything: (quiet = false) => relinkAll(store.listCards({ open: false }), quiet),
    /** Linear said a card changed (or we saw it for the first time). */
    onCardChange: (card: CardRow, quiet: boolean) => relink(card, quiet),
    /** You typed a prompt; any card it names may now belong to this session. */
    onPrompt: (_sessionId: string, prompt: string) => relinkAll(byIdentifiers(prompt)),
    /** A session is on a branch: the card whose Linear branch it is, and cards the name mentions. */
    onBranchSeen: (_sessionId: string, _repo: string, branch: string) =>
      relinkAll([store.cardByBranchName(branch), ...byIdentifiers(branch)]),
    /** A PR got (or changed) its workflow; cards it names follow it. */
    onPrLinked: (pr: Pick<PrRow, 'title' | 'head_ref'>) => relinkAll(byIdentifiers(`${pr.title} ${pr.head_ref}`)),
    /** For a PR with no workflow of its own: the workflow of a card it names. */
    sessionForPr(pr: Pick<PrRow, 'title' | 'head_ref'>) {
      for (const card of byIdentifiers(`${pr.title} ${pr.head_ref}`)) {
        const s = card?.session_id ? store.getSession(card.session_id) : undefined;
        if (s) return s;
      }
      return undefined;
    },
    /** You moved a card to a workflow, or detached it (null). Auto-linking won't change it again. */
    async setByHand(card: CardRow, sessionId: string | null) {
      store.setCardSession(card.id, sessionId, true);
      if (sessionId && sessionId !== card.session_id) await announce(store.getCard(card.id)!, sessionId, 'moved here', false);
    },
  };
}

export type CardLinker = ReturnType<typeof createCardLinker>;
