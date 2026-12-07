import './style.css';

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
  repo: string; number: number; title: string; head_ref: string; base_ref: string; state: 'open' | 'closed';
  draft: number; merged: number; url: string; additions: number | null; deletions: number | null;
  ci: 'none' | 'pending' | 'passed' | 'failed'; updated_at: string;
  session: { id: string; title: string | null; cwd: string; colorInfo: ColorInfo } | null;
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

/** A PR card with a picker to move it to another workflow or detach it. */
function prCard(p: Pr, sessions: Session[]) {
  const [cls, label] = prStatus(p);
  const size = p.additions != null && p.deletions != null ? ` · +${p.additions} −${p.deletions}` : '';
  const choices = sessions.filter((s) => s.status !== 'ended' || s.id === p.session?.id);
  const options = [
    `<option value="">No workflow</option>`,
    ...choices.map((s) => `<option value="${h(s.id)}"${s.id === p.session?.id ? ' selected' : ''}>${h(s.colorInfo.emoji)} ${h(name(s))}</option>`),
  ].join('');
  return `<div class="card" style="--wf:${p.session?.colorInfo.hex ?? NEUTRAL}">
    <div class="row"><strong><a href="${h(p.url)}" target="_blank" rel="noopener">${h(p.title)}</a></strong><span class="pill ${cls}">${label}</span></div>
    <div class="muted small">${h(p.repo)}#${p.number} · <code>${h(p.head_ref)}</code> → <code>${h(p.base_ref)}</code>${size} · ${ago(p.updated_at)}</div>
    <label class="small muted pick">Workflow
      <select data-pr="${h(p.repo)}/${p.number}">${options}</select></label>
  </div>`;
}

async function home() {
  const [sessions, approvals, prs] = await Promise.all([
    api<Session[]>('/api/sessions'), api<Approval[]>('/api/approvals'), api<Pr[]>('/api/prs'),
  ]);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const waiting = sessions.filter((s) => s.status === 'waiting');
  const others = sessions.filter((s) => s.status === 'working' || s.status === 'needs_approval');
  const ended = sessions.filter((s) => s.status === 'ended').slice(0, 10);
  const nothing = !approvals.length && !waiting.length;
  return `
    <h2>Waiting on you</h2>
    ${nothing ? '<p class="muted">Nothing needs you right now.</p>' : ''}
    ${approvals.map((a) => approvalCard(a, byId.get(a.session_id))).join('')}
    ${waiting.map(sessionCard).join('')}
    ${prs.length ? `<h2>Open pull requests</h2>${prs.map((p) => prCard(p, sessions)).join('')}` : ''}
    ${others.length ? `<h2>Working</h2>${others.map(sessionCard).join('')}` : ''}
    ${ended.length ? `<h2>Recently ended</h2>${ended.map(sessionCard).join('')}` : ''}
    ${!sessions.length ? '<p class="muted">No Claude sessions seen yet. Install the hooks and start a session.</p>' : ''}`;
}

async function sessionPage(id: string) {
  const [{ session: s, events, approvals, prs }, sessions] = await Promise.all([
    api<{
      session: Session; events: { event: string; summary: string | null; at: string }[]; approvals: Approval[]; prs: Pr[];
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
    ${s.last_message ? `<h2>Last reply</h2><div class="card message" style="--wf:${s.colorInfo.hex}">${h(s.last_message)}</div>` : ''}
    <p class="muted small">To reply, open this session in the Claude app (Remote Control) or the terminal.</p>
    <h2>Activity</h2>
    <ul class="events">${events
      .map((e) => `<li><span class="muted small">${ago(e.at)}</span> <strong>${h(e.event)}</strong> ${h(e.summary ?? '')}</li>`)
      .join('')}</ul>`;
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
  const link = target.closest<HTMLAnchorElement>('a[data-link]');
  if (link && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    history.pushState(null, '', link.href);
    render();
  }
});

document.addEventListener('change', async (e) => {
  const sel = (e.target as HTMLElement).closest<HTMLSelectElement>('select[data-pr]');
  if (!sel) return;
  sel.disabled = true;
  try {
    await api(`/api/prs/${sel.dataset.pr}`, { method: 'PUT', body: JSON.stringify({ sessionId: sel.value || null }) });
  } catch (err) {
    alert((err as Error).message);
  }
  sel.blur();
  render();
});

// Don't redraw under an open picker.
const busy = () => document.activeElement instanceof HTMLSelectElement;

window.addEventListener('popstate', render);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && render());
setInterval(() => document.visibilityState === 'visible' && !busy() && render(), 5000);
render();
