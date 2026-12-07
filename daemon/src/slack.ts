import { createHmac, timingSafeEqual } from 'node:crypto';
import { config, slackEnabled } from './config.ts';

export type Block = Record<string, unknown>;

export interface SlackMessage {
  /** Plain text: this is what the phone notification shows. */
  text: string;
  /** Hex color for the side bar. */
  color: string;
  blocks: Block[];
  threadTs?: string | null;
  /** Also show a thread reply in the channel, so it notifies. */
  broadcast?: boolean;
}

type ApiResult = { ok: true; ts: string; channel?: { id?: string } | string };

async function api(method: string, body: Record<string, unknown>): Promise<ApiResult> {
  if (!slackEnabled) {
    console.log(`[slack dry-run] ${method}`, JSON.stringify(body, null, 2));
    return { ok: true, ts: `dry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` };
  }
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${config.slackBotToken}` },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; error?: string; ts?: string; channel?: { id?: string } | string };
  if (!json.ok) throw new Error(`Slack ${method} failed: ${json.error}`);
  return json as ApiResult;
}

let resolvedChannel: Promise<string> | null = null;

/**
 * Where messages go. A member ID (U… / W…) means "DM me": Slack posts those in a DM
 * conversation (D…), and chat.update only accepts that D… ID, so look it up once.
 */
function channel() {
  if (!/^[UW]/.test(config.slackChannel) || !slackEnabled) return Promise.resolve(config.slackChannel);
  resolvedChannel ??= api('conversations.open', { users: config.slackChannel })
    .then((r) => (typeof r.channel === 'object' && r.channel?.id) || config.slackChannel)
    .catch((err) => {
      resolvedChannel = null; // try again next time
      throw err;
    });
  return resolvedChannel;
}

export async function post(msg: SlackMessage) {
  const r = await api('chat.postMessage', {
    channel: await channel(),
    text: msg.text,
    attachments: [{ color: msg.color, blocks: msg.blocks }],
    unfurl_links: false,
    unfurl_media: false,
    ...(msg.threadTs ? { thread_ts: msg.threadTs, reply_broadcast: Boolean(msg.broadcast) } : {}),
  });
  return r.ts;
}

export async function update(ts: string, msg: Omit<SlackMessage, 'threadTs' | 'broadcast'>) {
  await api('chat.update', {
    channel: await channel(),
    ts,
    text: msg.text,
    attachments: [{ color: msg.color, blocks: msg.blocks }],
  });
}

/** Slack request signing: https://api.slack.com/authentication/verifying-requests-from-slack */
export function verifySlackSignature(
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  secret = config.slackSigningSecret,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  if (!secret || !timestamp || !signature) return false;
  if (!/^\d+$/.test(timestamp) || Math.abs(nowSeconds - Number(timestamp)) > 60 * 5) return false;
  const expected = 'v0=' + createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---- Block helpers ----

/** Slack mrkdwn needs &, <, > escaped. */
export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export const section = (mrkdwn: string): Block => ({ type: 'section', text: { type: 'mrkdwn', text: truncate(mrkdwn, 2900) } });

export const context = (mrkdwn: string): Block => ({ type: 'context', elements: [{ type: 'mrkdwn', text: truncate(mrkdwn, 2900) }] });

export const button = (
  text: string,
  opts: {
    actionId: string;
    value?: string;
    url?: string;
    style?: 'primary' | 'danger';
    /** Slack asks "are you sure?" before sending the action. */
    confirm?: { title: string; text: string; ok: string };
  },
): Block => ({
  type: 'button',
  text: { type: 'plain_text', text, emoji: true },
  action_id: opts.actionId,
  ...(opts.value ? { value: opts.value } : {}),
  ...(opts.url ? { url: opts.url } : {}),
  ...(opts.style ? { style: opts.style } : {}),
  ...(opts.confirm
    ? {
        confirm: {
          title: { type: 'plain_text', text: opts.confirm.title },
          text: { type: 'mrkdwn', text: opts.confirm.text },
          confirm: { type: 'plain_text', text: opts.confirm.ok },
          deny: { type: 'plain_text', text: 'Cancel' },
        },
      }
    : {}),
});

export const actions = (...elements: Block[]): Block => ({ type: 'actions', elements });

/**
 * Links in Slack go through /go, which hands the page to Chrome instead of Slack's
 * in-app browser. `path` must be a path on this app, like /sessions/abc.
 */
export const appLink = (path: string) => `${config.publicBaseUrl}/go?to=${encodeURIComponent(path)}`;
