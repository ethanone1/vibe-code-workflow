import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { colorFor } from './colors.ts';
import type { ApprovalRow, CardRow, SessionRow, Store } from './db.ts';
import { gitInfo } from './git.ts';
import * as slack from './slack.ts';

/** The JSON Claude Code sends a hook on stdin (fields vary by event). */
export interface HookPayload {
  hook_event_name: string;
  session_id: string;
  cwd: string;
  transcript_path?: string;
  permission_mode?: string;
  session_title?: string;
  // UserPromptSubmit
  prompt?: string;
  // Stop
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  // Notification
  message?: string;
  notification_type?: string;
  // SessionStart / SessionEnd
  source?: string;
  reason?: string;
  // PermissionRequest
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  mcp_server?: string;
}

export type Decision = 'allowed' | 'denied';

/** What the PermissionRequest hook prints. Empty object = no decision (normal prompt). */
export type PermissionHookOutput =
  | Record<string, never>
  | { hookSpecificOutput: { hookEventName: 'PermissionRequest'; decision: { behavior: 'allow' } | { behavior: 'deny'; message: string } } };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function summarizeToolInput(tool: string, input: Record<string, unknown> = {}) {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (tool === 'Bash' || tool === 'PowerShell') return str(input.command) || JSON.stringify(input);
  if (['Edit', 'Write', 'Read', 'NotebookEdit', 'MultiEdit'].includes(tool)) return str(input.file_path) || JSON.stringify(input);
  if (tool === 'WebFetch') return str(input.url) || JSON.stringify(input);
  return JSON.stringify(input, null, 2);
}

export function createWorkflow(
  store: Store,
  opts: {
    holdSeconds: number;
    onBranchSeen?: (sessionId: string, repo: string, branch: string) => void;
    /** After a prompt is recorded (card identifiers in it attach cards to this session). */
    onPrompt?: (sessionId: string, prompt: string) => void;
    /** In Progress Linear cards this session works on; its "waiting on you" messages name them. */
    workingCards?: (sessionId: string) => CardRow[];
  },
) {
  const waiters = new Map<string, (d: Decision) => void>();
  const chains = new Map<string, Promise<unknown>>();

  /** Run work for one session in order, so concurrent hooks can't race each other. */
  function serial<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    chains.set(sessionId, next.catch(() => {}));
    return next;
  }

  const safe = async <T>(label: string, fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (err) {
      console.error(`[vcf] ${label}:`, err instanceof Error ? err.message : err);
      return undefined;
    }
  };

  const label = (s: SessionRow) => `${colorFor(s.color).emoji} ${s.title || basename(s.cwd)}`;
  const where = (s: SessionRow) => [s.repo, s.branch].filter(Boolean).join(' @ ') || s.cwd;
  const sessionPath = (s: SessionRow) => `/sessions/${encodeURIComponent(s.id)}`;

  /** Keeps the session's branch history, which is how PRs find the workflow that made them. */
  function noteBranch(sessionId: string, repo: string | null, branch: string | null) {
    if (!repo || !branch) return;
    store.recordBranch(sessionId, repo, branch);
    opts.onBranchSeen?.(sessionId, repo, branch);
  }

  async function ensureSession(p: HookPayload) {
    let s = store.getSession(p.session_id);
    if (!s) {
      const { repo, branch } = await gitInfo(p.cwd);
      store.insertSession({
        id: p.session_id,
        cwd: p.cwd,
        repo,
        branch,
        title: p.session_title || null,
        color: store.sessionCount(),
        status: 'working',
        transcript_path: p.transcript_path ?? null,
        permission_mode: p.permission_mode ?? null,
      });
      noteBranch(p.session_id, repo, branch);
      s = store.getSession(p.session_id)!;
    }
    return s;
  }

  /** One parent message per workflow; alerts are thread replies broadcast to the channel. */
  async function ensureParent(s: SessionRow) {
    if (s.slack_parent_ts) return s.slack_parent_ts;
    const ts = await slack.post(parentMessage(s));
    store.updateSession(s.id, { slack_parent_ts: ts });
    return ts;
  }

  function parentMessage(s: SessionRow): slack.SlackMessage {
    const c = colorFor(s.color);
    const ended = s.status === 'ended';
    return {
      text: `${label(s)}: ${where(s)}`,
      color: c.hex,
      blocks: [
        slack.section(`${c.emoji} *${slack.esc(s.title || basename(s.cwd))}*${ended ? '  _(ended)_' : ''}`),
        slack.context(slack.esc(where(s))),
        slack.actions(slack.button('Open workflow', { actionId: 'open', url: slack.appLink(sessionPath(s)) })),
      ],
    };
  }

  async function alert(s: SessionRow, msg: Omit<slack.SlackMessage, 'color' | 'threadTs' | 'broadcast'>) {
    const parent = await ensureParent(s);
    return slack.post({ ...msg, color: colorFor(s.color).hex, threadTs: parent, broadcast: true });
  }

  /** "📋 VCF-11 Title" for each In Progress card the session works on, so a waiting turn names its cards. */
  function cardLine(s: SessionRow): slack.Block[] {
    const cards = opts.workingCards?.(s.id) ?? [];
    if (!cards.length) return [];
    const list = cards.slice(0, 3).map((c) => `<${c.url}|${slack.esc(c.identifier)}> ${slack.esc(slack.truncate(c.title, 80))}`);
    return [slack.context(`📋 Working on ${list.join(', ')}${cards.length > 3 ? ` and ${cards.length - 3} more` : ''}`)];
  }

  // ---------- Turn done ----------

  function turnMessage(s: SessionRow, resolved: boolean): Omit<slack.SlackMessage, 'color'> {
    const body = (s.last_message || '').trim();
    if (resolved) {
      return {
        text: `${label(s)}: turn done (you replied)`,
        blocks: [slack.context(`✓ Turn done. You replied.  ${slack.esc(slack.truncate(body.split('\n')[0] || '', 120))}`)],
      };
    }
    return {
      text: `${label(s)}: turn done. ${slack.truncate(body.replace(/\s+/g, ' '), 140)}`,
      blocks: [
        slack.section(`*Turn done*\n${slack.esc(slack.truncate(body, 900)) || '_(no text)_'}`),
        ...cardLine(s),
        slack.actions(slack.button('Open', { actionId: 'open', url: slack.appLink(sessionPath(s)) })),
      ],
    };
  }

  async function resolveTurnMessage(s: SessionRow) {
    if (!s.slack_turn_ts) return;
    const ts = s.slack_turn_ts;
    store.updateSession(s.id, { slack_turn_ts: null });
    await safe('update turn message', () => slack.update(ts, { ...turnMessage(s, true), color: colorFor(s.color).hex }));
  }

  // ---------- Approvals ----------

  function approvalMessage(s: SessionRow, a: ApprovalRow): Omit<slack.SlackMessage, 'color'> {
    const input = slack.truncate(summarizeToolInput(a.tool_name, JSON.parse(a.tool_input)), 1500);
    const head = `*Approve \`${slack.esc(a.tool_name)}\`?*`;
    const code = '```' + input.replace(/```/g, "'''") + '```';
    if (a.status === 'pending') {
      return {
        text: `${label(s)}: approve ${a.tool_name}? ${slack.truncate(input.replace(/\s+/g, ' '), 100)}`,
        blocks: [
          slack.section(`${head}\n${code}`),
          ...cardLine(s),
          slack.actions(
            slack.button('Allow', { actionId: 'approval_allow', value: a.id, style: 'primary' }),
            slack.button('Deny', { actionId: 'approval_deny', value: a.id, style: 'danger' }),
            slack.button('Open', { actionId: 'open', url: slack.appLink(`/approvals/${a.id}`) }),
          ),
        ],
      };
    }
    const outcome =
      a.status === 'allowed'
        ? `✅ Allowed via ${a.decided_via}`
        : a.status === 'denied'
          ? `⛔ Denied via ${a.decided_via}`
          : a.decided_via === 'claude'
            ? '↩ Answered in Claude'
            : `⌛ Not answered in ${opts.holdSeconds}s. Answer it in Claude (terminal or Claude app).`;
    return {
      text: `${label(s)}: ${a.tool_name} ${a.status}`,
      blocks: [slack.section(`${head}\n${code}`), slack.context(outcome)],
    };
  }

  async function refreshApprovalMessage(a: ApprovalRow) {
    const s = store.getSession(a.session_id);
    if (!s || !a.slack_ts) return;
    await safe('update approval message', () => slack.update(a.slack_ts!, { ...approvalMessage(s, a), color: colorFor(s.color).hex }));
  }

  function settleSessionStatus(sessionId: string) {
    const s = store.getSession(sessionId);
    if (s && s.status === 'needs_approval' && store.pendingApprovals(sessionId).length === 0) {
      store.updateSession(sessionId, { status: 'working' });
    }
  }

  /** First answer wins (Slack, web app, timeout, or Claude itself). Returns false if already decided. */
  async function decide(id: string, status: Decision | 'expired', via: string) {
    if (!store.decideApproval(id, status, via)) return false;
    const a = store.getApproval(id)!;
    if (status !== 'expired') waiters.get(id)?.(status);
    waiters.delete(id);
    store.addEvent(a.session_id, 'Approval', `${a.tool_name}: ${status} via ${via}`);
    settleSessionStatus(a.session_id);
    await refreshApprovalMessage(a);
    return true;
  }

  /**
   * Holds a PermissionRequest hook until you answer in Slack or the web app, or until
   * the hold runs out. On timeout it returns no decision, so Claude shows its normal prompt.
   */
  async function handlePermissionRequest(p: HookPayload, abort?: AbortSignal): Promise<PermissionHookOutput> {
    const id = randomUUID();
    const decision = new Promise<Decision>((resolve) => waiters.set(id, resolve));

    await serial(p.session_id, async () => {
      const s = await ensureSession(p);
      store.insertApproval({
        id,
        session_id: s.id,
        tool_name: p.mcp_server ? `${p.mcp_server}:${p.tool_name}` : p.tool_name || 'tool',
        tool_input: JSON.stringify(p.tool_input ?? {}),
      });
      store.updateSession(s.id, { status: 'needs_approval', permission_mode: p.permission_mode ?? s.permission_mode });
      store.addEvent(s.id, 'PermissionRequest', `${p.tool_name}: ${slack.truncate(summarizeToolInput(p.tool_name || '', p.tool_input), 200)}`);
      const a = store.getApproval(id)!;
      await safe('post approval', async () => {
        const ts = await alert(s, approvalMessage(s, a));
        store.setApprovalSlackTs(id, ts);
      });
    });

    // If the hook process goes away (Claude moved on), close the request out.
    abort?.addEventListener('abort', () => void decide(id, 'expired', 'claude'));

    const result = await Promise.race([decision, sleep(opts.holdSeconds * 1000).then(() => null)]);
    if (result === null) {
      await decide(id, 'expired', 'timeout');
      return {};
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: result === 'allowed' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Denied from Vibe Code Flow.' },
      },
    };
  }

  // ---------- Other hook events ----------

  async function handleEvent(p: HookPayload) {
    return serial(p.session_id, async () => {
      let s = await ensureSession(p);
      const e = p.hook_event_name;

      if (p.session_title && p.session_title !== s.title) store.updateSession(s.id, { title: p.session_title });
      if (p.transcript_path && p.transcript_path !== s.transcript_path) store.updateSession(s.id, { transcript_path: p.transcript_path });

      switch (e) {
        case 'SessionStart': {
          const { branch, repo } = await gitInfo(p.cwd);
          store.updateSession(s.id, { status: 'waiting', branch, repo, cwd: p.cwd });
          noteBranch(s.id, repo, branch);
          store.addEvent(s.id, e, p.source ?? null);
          break;
        }
        case 'UserPromptSubmit': {
          if (!s.title && p.prompt) store.updateSession(s.id, { title: slack.truncate(p.prompt.replace(/\s+/g, ' ').trim(), 60) });
          store.updateSession(s.id, { status: 'working' });
          store.addEvent(s.id, e, slack.truncate(p.prompt ?? '', 300));
          if (p.prompt) opts.onPrompt?.(s.id, p.prompt);
          await resolveTurnMessage(store.getSession(s.id)!);
          break;
        }
        case 'Stop': {
          if (p.stop_hook_active) break;
          const { branch, repo } = await gitInfo(p.cwd);
          store.updateSession(s.id, { status: 'waiting', last_message: p.last_assistant_message ?? null, branch: branch ?? s.branch, repo: repo ?? s.repo });
          noteBranch(s.id, repo ?? s.repo, branch);
          store.addEvent(s.id, e, slack.truncate(p.last_assistant_message ?? '', 300));
          s = store.getSession(s.id)!;
          await resolveTurnMessage(s); // replace an older unanswered "turn done"
          await safe('post turn done', async () => {
            const ts = await alert(s, turnMessage(s, false));
            store.updateSession(s.id, { slack_turn_ts: ts });
          });
          break;
        }
        case 'Notification': {
          store.addEvent(s.id, e, `${p.notification_type ?? ''}: ${p.message ?? ''}`);
          const type = p.notification_type ?? '';
          // Turn ends are covered by Stop; idle reminders would only duplicate them.
          if (type === 'idle_prompt') break;
          const needsYou = ['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input'].includes(type);
          if (!needsYou) break;
          if (type === 'permission_prompt') {
            // Normally the PermissionRequest hook already alerted. Give it a moment to land.
            await sleep(2000);
            if (store.pendingApprovals(s.id).length > 0) break;
          }
          await safe('post needs input', () =>
            alert(s, {
              text: `${label(s)}: ${p.message || 'Claude needs your input'}`,
              blocks: [
                slack.section(`*Claude needs your input*\n${slack.esc(p.message || '')}`),
                slack.context('Answer it in Claude (terminal or Claude app).'),
                slack.actions(slack.button('Open', { actionId: 'open', url: slack.appLink(sessionPath(s)) })),
              ],
            }),
          );
          break;
        }
        case 'SessionEnd': {
          store.updateSession(s.id, { status: 'ended' });
          store.addEvent(s.id, e, p.reason ?? null);
          for (const a of store.pendingApprovals(s.id)) await decide(a.id, 'expired', 'claude');
          s = store.getSession(s.id)!;
          if (s.slack_parent_ts) {
            const ts = s.slack_parent_ts;
            await safe('update parent', () => slack.update(ts, parentMessage(s)));
          }
          break;
        }
        default:
          store.addEvent(s.id, e, null);
      }
    });
  }

  /** Post into a workflow's thread from outside (PR alerts). Serialized with the session's hooks. */
  const postInSession = (s: SessionRow, msg: Omit<slack.SlackMessage, 'color' | 'threadTs' | 'broadcast'>) =>
    serial(s.id, () => alert(store.getSession(s.id) ?? s, msg));

  /** A quiet reply in a workflow's thread (no broadcast, so it doesn't notify). */
  const noteInSession = (s: SessionRow, msg: Omit<slack.SlackMessage, 'color' | 'threadTs' | 'broadcast'>) =>
    serial(s.id, async () => {
      const cur = store.getSession(s.id) ?? s;
      return slack.post({ ...msg, color: colorFor(cur.color).hex, threadTs: await ensureParent(cur), broadcast: false });
    });

  return { handleEvent, handlePermissionRequest, decide, postInSession, noteInSession };
}

export type Workflow = ReturnType<typeof createWorkflow>;
