import './style.css';
import { COLLAPSE_LINES, parsePatch } from './diff.ts';
import { renderMarkdown } from './markdown.ts';

interface ColorInfo { name: string; hex: string; emoji: string }
interface Session {
  id: string; cwd: string; repo: string | null; branch: string | null; title: string | null;
  status: 'working' | 'waiting' | 'needs_approval' | 'ended'; last_message: string | null;
  updated_at: string; colorInfo: ColorInfo; pendingApprovals: number;
}
interface Approval {
  id: string; session_id: string; tool_name: string; tool_input: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired'; decided_via: string | null; created_at: string;
}

interface Pr {
  repo: string; number: number; title: string; head_ref: string; head_sha: string; base_ref: string; state: 'open' | 'closed';
  draft: number; merged: number; url: string; additions: number | null; deletions: number | null;
  ci: 'none' | 'pending' | 'passed' | 'failed'; updated_at: string;
  session: { id: string; title: string | null; cwd: string; colorInfo: ColorInfo } | null;
}

interface Card {
  id: string; identifier: string; title: string; url: string; state_name: string; state_type: string;
  labels: string[]; assignee_name: string | null; link_manual: number; updated_at: string;
  team_key: string; description: string | null; priority: number | null; state_position: number | null; mine: boolean;
  session: { id: string; title: string | null; cwd: string; colorInfo: ColorInfo } | null;
  attention: { reason: 'mention' | 'label' | 'stale' | 'claude'; detail: string | null; since: string }[];
}

const reasonText: Record<Card['attention'][number]['reason'], string> = {
  mention: '💬 Mentioned you', label: '🙋 Needs your input', stale: '💤 No activity', claude: '⏳ Claude is waiting',
};

interface Check { kind: 'run' | 'suite' | 'status'; name: string; status: string; conclusion: string | null; url: string | null }
interface Comment { user: string; body: string; created_at: string; url: string; path?: string; line?: number | null; state?: string }
interface PrFile { filename: string; previous_filename?: string; status: string; additions: number; deletions: number; patch?: string }
interface PrDetail {
  body: string; files: PrFile[]; filesTruncated: boolean; reviews: Comment[]; reviewComments: Comment[]; comments: Comment[];
}

const app = document.getElementById('app')!;
const updated = document.getElementById('updated')!;

const h = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

const statusLabel: Record<Session['status'], string> = {
  needs_approval: 'Needs approval',
  waiting: 'Waiting on you',
  working: 'Working',
  ended: 'Ended',
};

const name = (s: Pick<Session, 'title' | 'cwd'>) => s.title || s.cwd.split(/[\\/]/).pop() || s.cwd;
const where = (s: Session) => [s.repo, s.branch].filter(Boolean).join(' @ ') || s.cwd;

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

function summarize(tool: string, raw: string) {
  try {
    const input = JSON.parse(raw);
    if (typeof input.command === 'string') return input.command;
    if (typeof input.file_path === 'string') return input.file_path;
    if (typeof input.url === 'string') return input.url;
    return JSON.stringify(input, null, 2);
  } catch {
    return raw || tool;
  }
}

function sessionCard(s: Session) {
  return `<a class="card" href="/sessions/${encodeURIComponent(s.id)}" data-link style="--wf:${s.colorInfo.hex}">
    <div class="row"><strong>${h(s.colorInfo.emoji)} ${h(name(s))}</strong><span class="pill ${s.status}">${statusLabel[s.status]}</span></div>
    <div class="muted small">${h(where(s))} · ${ago(s.updated_at)}</div>
    ${s.status === 'waiting' && s.last_message ? `<p class="snippet">${h(s.last_message.slice(0, 220))}</p>` : ''}
  </a>`;
}

function approvalCard(a: Approval, s?: Session | null) {
  const color = s?.colorInfo.hex ?? '#64748b';
  const decided = a.status !== 'pending';
  return `<div class="card" style="--wf:${color}">
    <div class="row"><strong>${s ? h(s.colorInfo.emoji) + ' ' + h(name(s)) : 'Session'}</strong><span class="muted small">${ago(a.created_at)}</span></div>
    <div>Approve <code>${h(a.tool_name)}</code>?</div>
    <pre>${h(summarize(a.tool_name, a.tool_input))}</pre>
    ${
      decided
        ? `<div class="muted">${a.status === 'allowed' ? '✅ Allowed' : a.status === 'denied' ? '⛔ Denied' : '⌛ Expired'}${a.decided_via ? ` via ${h(a.decided_via)}` : ''}</div>`
        : `<div class="actions">
            <button class="allow" data-decide="allow" data-id="${a.id}">Allow</button>
            <button class="deny" data-decide="deny" data-id="${a.id}">Deny</button>
          </div>`
    }
  </div>`;
}

const NEUTRAL = '#64748b';

const prStatus = (p: Pr) =>
  p.merged ? ['merged', 'Merged'] : p.state === 'closed' ? ['ended', 'Closed'] : p.draft ? ['ended', 'Draft']
  : p.ci === 'passed' ? ['passed', 'CI passed'] : p.ci === 'failed' ? ['failed', 'CI failed']
  : p.ci === 'pending' ? ['working', 'CI running'] : ['ended', 'No CI'];

const prHref = (p: Pick<Pr, 'repo' | 'number'>) => `/prs/${p.repo.split('/').map(encodeURIComponent).join('/')}/${p.number}`;

/** CI passed first; within each part, PRs of the same workflow sit together, newest first. */
function prSections(prs: Pr[], sessions: Session[]) {
  const open = prs.filter((p) => p.state === 'open');
  const order = (list: Pr[]) =>
    [...list].sort((a, b) => (a.session?.id ?? '~').localeCompare(b.session?.id ?? '~') || b.updated_at.localeCompare(a.updated_at));
  const ready = order(open.filter((p) => p.ci === 'passed' && !p.draft));
  const rest = order(open.filter((p) => !(p.ci === 'passed' && !p.draft)));
  return `${ready.length ? `<h2>PRs ready for review</h2>${ready.map((p) => prCard(p, sessions)).join('')}` : ''}
    ${rest.length ? `<h2>Other open PRs</h2>${rest.map((p) => prCard(p, sessions)).join('')}` : ''}`;
}

/** A PR card with a picker to move it to another workflow or detach it. */
function prCard(p: Pr, sessions: Session[]) {
  const [cls, label] = prStatus(p);
  const size = p.additions != null && p.deletions != null ? ` · +${p.additions} −${p.deletions}` : '';
  const options = workflowOptions(sessions, p.session?.id);
  return `<div class="card" style="--wf:${p.session?.colorInfo.hex ?? NEUTRAL}">
    <div class="row"><strong><a href="${prHref(p)}" data-link>${h(p.title)}</a></strong><span class="pill ${cls}">${label}</span></div>
    <div class="muted small">${h(p.repo)}#${p.number} · <code>${h(p.head_ref)}</code> → <code>${h(p.base_ref)}</code>${size} · ${ago(p.updated_at)}</div>
    <label class="small muted pick">Workflow
      <select data-pr="${h(p.repo)}/${p.number}">${options}</select></label>
  </div>`;
}

const cardStatus = (c: Card) =>
  c.state_type === 'started' ? 'working' : c.state_type === 'completed' ? 'merged' : 'ended';

/** Workflow picker options; ended sessions only when one is the current choice. */
function workflowOptions(sessions: Session[], current: string | undefined) {
  const choices = sessions.filter((s) => s.status !== 'ended' || s.id === current);
  return [
    `<option value="">No workflow</option>`,
    ...choices.map((s) => `<option value="${h(s.id)}"${s.id === current ? ' selected' : ''}>${h(s.colorInfo.emoji)} ${h(name(s))}</option>`),
  ].join('');
}

/** A Linear card with a picker to move it to another workflow or detach it. */
function cardCard(c: Card, sessions: Session[]) {
  const labels = c.labels.map((l) => `<span class="tag">${h(l)}</span>`).join(' ');
  return `<div class="card" style="--wf:${c.session?.colorInfo.hex ?? NEUTRAL}">
    <div class="row"><strong><a href="/cards/${encodeURIComponent(c.identifier)}" data-link>${h(c.identifier)} ${h(c.title)}</a></strong><span class="pill ${cardStatus(c)}">${h(c.state_name)}</span></div>
    <div class="muted small">${c.assignee_name ? `${h(c.assignee_name)} · ` : ''}${ago(c.updated_at)}${labels ? ` · ${labels}` : ''}</div>
    ${c.attention.map((a) => `<div class="small attn"><strong>${reasonText[a.reason]}</strong>${a.detail ? ` <span class="muted">${h(a.detail)}</span>` : ''}</div>`).join('')}
    <label class="small muted pick">Workflow
      <select data-card="${h(c.identifier)}">${workflowOptions(sessions, c.session?.id)}</select></label>
  </div>`;
}

/** Cards grouped by status, furthest along first (In Review, In Progress, Ready, Backlog). */
function cardsByStatus(list: Card[], sessions: Session[]) {
  const groups = new Map<string, { pos: number; cards: Card[] }>();
  for (const c of list) {
    const key = `${c.team_key}:${c.state_name}`;
    const g = groups.get(key) ?? { pos: c.state_position ?? -1, cards: [] };
    g.cards.push(c);
    groups.set(key, g);
  }
  const teams = new Set(list.map((c) => c.team_key)).size;
  return [...groups.entries()]
    .sort((a, b) => b[1].pos - a[1].pos || a[0].localeCompare(b[0]))
    .map(([key, g]) => `<h3>${h(teams > 1 ? key.replace(':', ' · ') : key.split(':').slice(1).join(':'))} <span class="muted small">${g.cards.length}</span></h3>
      ${cardOrder(g.cards).map((c) => cardCard(c, sessions)).join('')}`)
    .join('');
}

/** Cards of the same workflow sit together (unattached last), newest first. */
const cardOrder = (list: Card[]) =>
  [...list].sort((a, b) => (a.session?.id ?? '~').localeCompare(b.session?.id ?? '~') || b.updated_at.localeCompare(a.updated_at));

async function home() {
  const [sessions, approvals, prs, cards] = await Promise.all([
    api<Session[]>('/api/sessions'), api<Approval[]>('/api/approvals'), api<Pr[]>('/api/prs'), api<Card[]>('/api/cards'),
  ]);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const waiting = sessions.filter((s) => s.status === 'waiting');
  const others = sessions.filter((s) => s.status === 'working' || s.status === 'needs_approval');
  const ended = sessions.filter((s) => s.status === 'ended').slice(0, 10);
  const needMe = cardOrder(cards.filter((c) => c.attention.length));
  const myCards = cards.filter((c) => !c.attention.length && c.mine);
  const theirCards = cards.filter((c) => !c.attention.length && !c.mine);
  const nothing = !approvals.length && !waiting.length && !needMe.length;
  return `
    <h2>Waiting on you</h2>
    ${nothing ? '<p class="muted">Nothing needs you right now.</p>' : ''}
    ${approvals.map((a) => approvalCard(a, byId.get(a.session_id))).join('')}
    ${waiting.map(sessionCard).join('')}
    ${needMe.map((c) => cardCard(c, sessions)).join('')}
    ${prSections(prs, sessions)}
    ${myCards.length ? `<h2>My cards</h2>${cardsByStatus(myCards, sessions)}` : ''}
    ${theirCards.length ? `<details class="more"><summary>Other cards in your teams (${theirCards.length})</summary>${cardsByStatus(
      [...theirCards].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 60), sessions,
    )}${theirCards.length > 60 ? `<p class="muted small">Showing the 60 most recently updated.</p>` : ''}</details>` : ''}
    ${others.length ? `<h2>Working</h2>${others.map(sessionCard).join('')}` : ''}
    ${ended.length ? `<h2>Recently ended</h2>${ended.map(sessionCard).join('')}` : ''}
    ${!sessions.length ? '<p class="muted">No Claude sessions seen yet. Install the hooks and start a session.</p>' : ''}
    <p class="small"><a href="/settings" data-link>Settings: Linear teams →</a></p>`;
}

interface LinearTeamInfo {
  id: string; key: string; name: string; private: boolean; watched: boolean;
  webhook: string | null; lastDelivery: string | null; lastPoll: string | null;
}

const webhookText = (t: LinearTeamInfo) =>
  !t.webhook ? 'no webhook: polled every minute'
  : t.webhook === 'public' ? '"All public teams" webhook'
  : t.webhook === '*' ? 'webhook (single secret)'
  : 'its own webhook';

/** Settings: pick the Linear teams to watch, and see how each one's changes arrive. */
async function settingsPage() {
  const s = await api<{ enabled: boolean; teams: LinearTeamInfo[] }>('/api/settings/linear');
  if (!s.enabled) return `<h1>Settings</h1><p class="muted">Linear isn't set up. Put <code>VCF_LINEAR_API_KEY</code> in <code>.env</code> and restart the daemon.</p>`;
  const teams = [...s.teams].sort((a, b) => Number(b.watched) - Number(a.watched) || a.key.localeCompare(b.key));
  return `
    <h1>Settings</h1>
    <h2>Linear teams to watch</h2>
    <p class="muted small">Cards from these teams show here. Alerts are only about your cards (assigned to you, or linked to a workflow) and @mentions of you. Teams your API key can't see aren't listed: give the key access to them in Linear.</p>
    <form id="teams">
      ${teams.map((t) => `<label class="card team">
        <input type="checkbox" name="team" value="${h(t.key)}"${t.watched ? ' checked' : ''}>
        <span><strong>${h(t.key)}</strong> ${h(t.name)} <span class="muted small">${t.private ? 'private' : 'public'}</span><br>
        <span class="muted small">${t.watched ? `${webhookText(t)}${t.lastDelivery ? ` · last delivery ${ago(t.lastDelivery)}` : t.webhook ? ' · no delivery yet' : ''}${t.lastPoll ? ` · polled ${ago(t.lastPoll)}` : ''}` : webhookText(t)}</span></span>
      </label>`).join('')}
      <div class="actions"><button class="allow" type="submit">Save</button></div>
      <p id="teams-msg" class="small" hidden></p>
    </form>
    <p class="muted small">Webhook secrets live in <code>.env</code> as <code>VCF_LINEAR_WEBHOOK_SECRETS</code> (see the README). A private team needs its own webhook; one "All public teams" webhook covers every public team.</p>`;
}

async function sessionPage(id: string) {
  const [{ session: s, events, approvals, prs, cards }, sessions] = await Promise.all([
    api<{
      session: Session; events: { event: string; summary: string | null; at: string }[]; approvals: Approval[]; prs: Pr[]; cards: Card[];
    }>(`/api/sessions/${encodeURIComponent(id)}`),
    api<Session[]>('/api/sessions'),
  ]);
  return `
    <div class="hero" style="--wf:${s.colorInfo.hex}">
      <h1>${h(s.colorInfo.emoji)} ${h(name(s))}</h1>
      <div class="muted small">${h(where(s))}</div>
      <div><span class="pill ${s.status}">${statusLabel[s.status]}</span></div>
    </div>
    ${approvals.map((a) => approvalCard(a, s)).join('')}
    ${prs.length ? `<h2>Pull requests</h2>${prs.map((p) => prCard(p, sessions)).join('')}` : ''}
    ${cards.length ? `<h2>Linear cards</h2>${cards.map((c) => cardCard(c, sessions)).join('')}` : ''}
    ${s.last_message ? `<h2>Last reply</h2><div class="card md" style="--wf:${s.colorInfo.hex}">${renderMarkdown(s.last_message)}</div>` : ''}
    <p class="muted small">To reply, open this session in the Claude app (Remote Control) or the terminal.</p>
    <h2>Activity</h2>
    <ul class="events">${events
      .map((e) => `<li><span class="muted small">${ago(e.at)}</span> <strong>${h(e.event)}</strong> ${h(e.summary ?? '')}</li>`)
      .join('')}</ul>`;
}

const checkIcon = (c: Check) =>
  c.status !== 'completed' ? '⏳' : c.conclusion === 'success' ? '✅' : ['skipped', 'neutral'].includes(c.conclusion ?? '') ? '⚪' : '❌';

const reviewLabel: Record<string, string> = { APPROVED: '✅ approved', CHANGES_REQUESTED: '✋ requested changes', COMMENTED: 'reviewed', DISMISSED: 'review dismissed' };

function commentBlock(c: Comment, what = 'commented') {
  return `<div class="comment">
    <div class="small"><strong>${h(c.user)}</strong> <span class="muted">${h(what)}${c.line ? ` on line ${c.line}` : ''} · <a href="${h(c.url)}" target="_blank" rel="noopener">${ago(c.created_at)}</a></span></div>
    ${c.body ? `<div class="body md">${renderMarkdown(c.body)}</div>` : ''}
  </div>`;
}

function fileBlock(f: PrFile, notes: Comment[]) {
  const lines = f.patch ? parsePatch(f.patch) : [];
  const open = lines.length > 0 && lines.length <= COLLAPSE_LINES && f.status !== 'removed';
  const name = f.previous_filename && f.status === 'renamed' ? `${f.previous_filename} → ${f.filename}` : f.filename;
  const rows = lines
    .map((l) =>
      l.kind === 'hunk' || l.kind === 'note'
        ? `<div class="ln ${l.kind}"><span class="no"></span><span class="tx">${h(l.text)}</span></div>`
        : `<div class="ln ${l.kind}"><span class="no">${l.newNo ?? l.oldNo ?? ''}</span><span class="tx">${h(l.text) || ' '}</span></div>`,
    )
    .join('');
  return `<details class="file"${open ? ' open' : ''}>
    <summary><span class="fname">${h(name)}</span> <span class="small"><span class="plus">+${f.additions}</span> <span class="minus">−${f.deletions}</span>${notes.length ? ` · 💬 ${notes.length}` : ''}${f.status === 'added' || f.status === 'removed' ? ` · ${f.status}` : ''}</span></summary>
    ${notes.map((c) => commentBlock(c)).join('')}
    ${f.patch ? `<div class="diff">${rows}</div>` : '<p class="muted small">No diff to show (binary file or too large). Open it on GitHub.</p>'}
  </details>`;
}

async function prPage(repo: string, number: string) {
  const [{ pr: p, detail, error }, sessions] = await Promise.all([
    api<{ pr: Pr & { checks: Check[] }; detail: PrDetail | null; error: string | null }>(`/api/prs/${repo}/${number}`),
    api<Session[]>('/api/sessions'),
  ]);
  const [cls, label] = prStatus(p);
  const color = p.session?.colorInfo.hex ?? NEUTRAL;
  const checks = p.checks.filter((c) => c.kind !== 'suite');
  const wrap = localStorage.getItem('vcf.wrap') !== 'off';
  const talk = detail
    ? [
        ...detail.reviews.map((c) => ({ c, what: reviewLabel[c.state ?? ''] ?? 'reviewed' })),
        ...detail.comments.map((c) => ({ c, what: 'commented' })),
      ].sort((a, b) => a.c.created_at.localeCompare(b.c.created_at))
    : [];
  const notesFor = (f: PrFile) => (detail?.reviewComments ?? []).filter((c) => c.path === f.filename);
  return `
    <div class="hero" style="--wf:${color}">
      <h1>${h(p.title)}</h1>
      <div class="muted small">${h(p.repo)}#${p.number} · <code>${h(p.head_ref)}</code> → <code>${h(p.base_ref)}</code>${
        p.additions != null ? ` · <span class="plus">+${p.additions}</span> <span class="minus">−${p.deletions}</span>` : ''
      }</div>
      <div class="row start"><span class="pill ${cls}">${label}</span><a class="small" href="${h(p.url)}" target="_blank" rel="noopener">Open on GitHub ↗</a></div>
      ${
        p.state === 'open' && !p.draft && (p.ci === 'passed' || p.ci === 'none')
          ? `<div class="actions"><button class="merge" data-merge="${h(p.repo)}/${p.number}" data-sha="${h(p.head_sha)}"
               data-title="${h(p.title)}" data-base="${h(p.base_ref)}" data-head="${h(p.head_ref)}">Merge</button></div>
             <p id="merge-msg" class="small" hidden></p>`
          : ''
      }
    </div>
    ${prCard(p, sessions).replace('class="card"', 'class="card compact"')}
    ${error ? `<p class="error">Couldn't read this PR from GitHub: ${h(error)}</p>` : ''}
    ${detail ? `<h2>Description</h2><div class="card md" style="--wf:${color}">${renderMarkdown(detail.body) || '<p class="muted">No description.</p>'}</div>` : ''}
    <h2>Checks</h2>
    ${
      checks.length
        ? `<ul class="checks">${checks
            .map((c) => `<li>${checkIcon(c)} ${c.url ? `<a href="${h(c.url)}" target="_blank" rel="noopener">${h(c.name)}</a>` : h(c.name)} <span class="muted small">${h(c.conclusion ?? c.status)}</span></li>`)
            .join('')}</ul>`
        : '<p class="muted small">No checks on this commit.</p>'
    }
    ${talk.length ? `<h2>Reviews and comments</h2>${talk.map((t) => commentBlock(t.c, t.what)).join('')}` : ''}
    ${
      detail
        ? `<div class="row"><h2>Files (${detail.files.length}${detail.filesTruncated ? '+' : ''})</h2>
            <label class="small muted"><input type="checkbox" id="wrap"${wrap ? ' checked' : ''}> Wrap lines</label></div>
          <div class="files${wrap ? ' wrap' : ''}">${detail.files.map((f) => fileBlock(f, notesFor(f))).join('')}</div>`
        : ''
    }`;
}

interface CardEvent { kind: string; from_state: string | null; to_state: string | null; actor_name: string | null; at: string }
interface CardComment { user_name: string | null; body: string; created_at: string }

const eventText = (e: CardEvent) =>
  e.kind === 'state' ? `${e.from_state ?? '—'} → ${e.to_state}` : e.kind === 'label_added' ? `+ ${e.to_state}` : `− ${e.to_state}`;

const priorityName = ['', 'Urgent', 'High', 'Medium', 'Low'];

/** A card's page: status, people, description, linked workflow and PRs, comments and history. */
async function cardPage(identifier: string) {
  const [{ card: c, events, comments, prs }, sessions] = await Promise.all([
    api<{ card: Card; events: CardEvent[]; comments: CardComment[]; prs: Pr[] }>(`/api/cards/${encodeURIComponent(identifier)}`),
    api<Session[]>('/api/sessions'),
  ]);
  const color = c.session?.colorInfo.hex ?? NEUTRAL;
  const facts = [
    h(c.team_key),
    c.assignee_name ? h(c.assignee_name) : 'Unassigned',
    c.priority ? `${priorityName[c.priority] ?? ''} priority` : '',
    `updated ${ago(c.updated_at)}`,
  ].filter(Boolean).join(' · ');
  const labels = c.labels.map((l) => `<span class="tag">${h(l)}</span>`).join(' ');
  return `
    <div class="hero" style="--wf:${color}">
      <div class="muted small">${h(c.identifier)}</div>
      <h1>${h(c.title)}</h1>
      <div class="muted small">${facts}</div>
      ${labels ? `<div>${labels}</div>` : ''}
      <div class="row start"><span class="pill ${cardStatus(c)}">${h(c.state_name)}</span></div>
      <div class="actions"><a class="button" href="${h(c.url)}" target="_blank" rel="noopener">Open in Linear ↗</a></div>
    </div>
    ${cardCard(c, sessions).replace('class="card"', 'class="card compact"')}
    <h2>Description</h2>
    <div class="card md" style="--wf:${color}">${renderMarkdown(c.description) || '<p class="muted">No description.</p>'}</div>
    ${prs.length ? `<h2>Pull requests</h2>${prs.map((p) => prCard(p, sessions)).join('')}` : ''}
    <h2>Comments</h2>
    ${comments.map((m) => `<div class="comment"><div class="small"><strong>${h(m.user_name ?? 'Someone')}</strong> <span class="muted">${ago(m.created_at)}</span></div><div class="body md">${renderMarkdown(m.body)}</div></div>`).join('') || '<p class="muted small">No comments.</p>'}
    <h2>History</h2>
    <ul class="events">${events.map((e) => `<li><span class="muted small">${ago(e.at)}</span> ${h(eventText(e))}${e.actor_name ? ` <span class="muted small">by ${h(e.actor_name)}</span>` : ''}</li>`).join('') || '<li class="muted">Nothing yet.</li>'}</ul>
    <p class="muted small">To change status, assign or comment, <a href="${h(c.url)}" target="_blank" rel="noopener">open it in Linear</a>.</p>`;
}

async function approvalPage(id: string) {
  const { approval, session } = await api<{ approval: Approval; session: Session | null }>(`/api/approvals/${encodeURIComponent(id)}`);
  return `${approvalCard(approval, session)}
    ${session ? `<p><a href="/sessions/${encodeURIComponent(session.id)}" data-link>Open workflow →</a></p>` : ''}`;
}

async function render() {
  const path = location.pathname;
  let m: RegExpMatchArray | null;
  try {
    let html: string;
    if ((m = path.match(/^\/sessions\/([^/]+)$/))) html = await sessionPage(decodeURIComponent(m[1]));
    else if ((m = path.match(/^\/approvals\/([^/]+)$/))) html = await approvalPage(decodeURIComponent(m[1]));
    else if ((m = path.match(/^\/prs\/([^/]+\/[^/]+)\/(\d+)$/))) html = await prPage(m[1], m[2]);
    else if ((m = path.match(/^\/cards\/([^/]+)$/))) html = await cardPage(decodeURIComponent(m[1]));
    else if (path === '/settings') html = await settingsPage();
    else html = await home();
    app.innerHTML = html;
    updated.textContent = `Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  } catch (err) {
    app.innerHTML = `<p class="error">Couldn't load: ${h((err as Error).message)}</p>`;
  }
}

document.addEventListener('click', async (e) => {
  const target = e.target as HTMLElement;
  const btn = target.closest<HTMLButtonElement>('button[data-decide]');
  if (btn) {
    btn.disabled = true;
    try {
      await api(`/api/approvals/${btn.dataset.id}`, { method: 'POST', body: JSON.stringify({ decision: btn.dataset.decide }) });
    } catch (err) {
      alert((err as Error).message);
    }
    return render();
  }
  const merge = target.closest<HTMLButtonElement>('button[data-merge]');
  if (merge) {
    const d = merge.dataset;
    if (!confirm(`Merge "${d.title}" into ${d.base} and delete ${d.head}?`)) return;
    const msg = document.getElementById('merge-msg')!;
    merge.disabled = true;
    merge.textContent = 'Merging…';
    try {
      const r = await api<{ method: string; note?: string }>(`/api/prs/${d.merge}/merge`, { method: 'POST', body: JSON.stringify({ sha: d.sha }) });
      msg.className = 'small';
      msg.textContent = `Merged (${r.method}).${r.note ? ` ${r.note}` : ''}`;
      msg.hidden = false;
      setTimeout(render, 1500);
    } catch (err) {
      msg.className = 'small error';
      msg.textContent = `Couldn't merge: ${(err as Error).message}`;
      msg.hidden = false;
      merge.disabled = false;
      merge.textContent = 'Merge';
    }
    return;
  }
  const link = target.closest<HTMLAnchorElement>('a[data-link]');
  if (link && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    history.pushState(null, '', link.href);
    render();
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target as HTMLFormElement;
  if (form.id !== 'teams') return;
  e.preventDefault();
  const keys = [...form.querySelectorAll<HTMLInputElement>('input[name=team]:checked')].map((i) => i.value);
  const btn = form.querySelector('button')!;
  const msg = document.getElementById('teams-msg')!;
  btn.disabled = true;
  btn.textContent = 'Saving… (new teams are copied in)';
  try {
    await api('/api/settings/linear', { method: 'PUT', body: JSON.stringify({ teams: keys }) });
    msg.className = 'small';
    msg.textContent = `Watching ${keys.join(', ') || 'no teams'}.`;
    msg.hidden = false;
    setTimeout(render, 1200);
  } catch (err) {
    msg.className = 'small error';
    msg.textContent = `Couldn't save: ${(err as Error).message}`;
    msg.hidden = false;
  }
  btn.disabled = false;
  btn.textContent = 'Save';
});

document.addEventListener('change', async (e) => {
  const wrapBox = e.target as HTMLInputElement;
  if (wrapBox.id === 'wrap') {
    localStorage.setItem('vcf.wrap', wrapBox.checked ? 'on' : 'off');
    document.querySelector('.files')?.classList.toggle('wrap', wrapBox.checked);
    return;
  }
  const sel = (e.target as HTMLElement).closest<HTMLSelectElement>('select[data-pr], select[data-card]');
  if (!sel) return;
  sel.disabled = true;
  const path = sel.dataset.pr ? `/api/prs/${sel.dataset.pr}` : `/api/cards/${encodeURIComponent(sel.dataset.card!)}`;
  try {
    await api(path, { method: 'PUT', body: JSON.stringify({ sessionId: sel.value || null }) });
  } catch (err) {
    alert((err as Error).message);
  }
  sel.blur();
  render();
});

// Don't redraw under an open picker, or on a PR page (it would close the files you opened).
const busy = () =>
  document.activeElement instanceof HTMLSelectElement || location.pathname.startsWith('/prs/') || location.pathname === '/settings';

window.addEventListener('popstate', render);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && render());
setInterval(() => document.visibilityState === 'visible' && !busy() && render(), 5000);
render();
