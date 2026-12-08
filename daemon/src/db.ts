import { DatabaseSync } from 'node:sqlite';

export type SessionStatus = 'working' | 'waiting' | 'needs_approval' | 'ended';
export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'expired';

export interface SessionRow {
  id: string;
  cwd: string;
  repo: string | null;
  branch: string | null;
  title: string | null;
  color: number;
  status: SessionStatus;
  transcript_path: string | null;
  permission_mode: string | null;
  last_message: string | null;
  slack_parent_ts: string | null;
  slack_turn_ts: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalRow {
  id: string;
  session_id: string;
  tool_name: string;
  tool_input: string;
  status: ApprovalStatus;
  decided_via: string | null;
  slack_ts: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface PrRow {
  repo: string;
  number: number;
  title: string;
  head_ref: string;
  head_sha: string;
  base_ref: string;
  author: string | null;
  state: 'open' | 'closed';
  draft: number;
  merged: number;
  url: string;
  installation_id: number | null;
  session_id: string | null;
  slack_ts: string | null;
  alerted_sha: string | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  /** When we first saw the current head_sha (for the no-CI wait). */
  head_seen_at: string | null;
  /** What the PR's Slack message shows now, as `state:sha`, so it is only edited on change. */
  alert_state: string | null;
  /** 1 when you set (or cleared) the workflow by hand; auto-linking leaves it alone. */
  link_manual: number;
  created_at: string;
  updated_at: string;
}

export interface CheckRow {
  repo: string;
  head_sha: string;
  /** run = check run, suite = check suite, status = commit status */
  kind: 'run' | 'suite' | 'status';
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
  updated_at: string;
}

export interface CardRow {
  id: string;
  identifier: string;
  team_id: string;
  team_key: string;
  title: string;
  description: string | null;
  url: string;
  state_id: string;
  state_name: string;
  /** Linear's state type: triage, backlog, unstarted, started, completed, canceled. */
  state_type: string;
  assignee_id: string | null;
  assignee_name: string | null;
  /** JSON array of label names. */
  labels: string;
  branch_name: string | null;
  priority: number | null;
  session_id: string | null;
  link_manual: number;
  /** Our link note in the workflow's thread. */
  slack_ts: string | null;
  /** The status alert (Ready / In Review), and the status it was sent for. */
  alert_ts: string | null;
  alert_state: string | null;
  created_at: string;
  updated_at: string;
  synced_at: string;
}

export interface CardEventRow {
  id: string;
  card_id: string;
  kind: string;
  from_state: string | null;
  to_state: string | null;
  actor_id: string | null;
  actor_name: string | null;
  at: string;
}

export interface CardCommentRow {
  id: string;
  card_id: string;
  user_id: string | null;
  user_name: string | null;
  body: string;
  created_at: string;
}

/** A place a session touched that may name a Linear card. */
export interface Mention {
  session_id: string;
  text: string;
  at: string;
}

export interface AttentionRow {
  id: number;
  card_id: string;
  /** mention | label | stale */
  reason: string;
  /** What makes this occurrence unique: the comment id, the label event id, or the quiet-since time. */
  key: string;
  detail: string | null;
  opened_at: string;
  resolved_at: string | null;
  resolved_why: string | null;
  slack_ts: string | null;
}

export function openDb(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      repo TEXT,
      branch TEXT,
      title TEXT,
      color INTEGER NOT NULL,
      status TEXT NOT NULL,
      transcript_path TEXT,
      permission_mode TEXT,
      last_message TEXT,
      slack_parent_ts TEXT,
      slack_turn_ts TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_input TEXT NOT NULL,
      status TEXT NOT NULL,
      decided_via TEXT,
      slack_ts TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      summary TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id);
    CREATE TABLE IF NOT EXISTS prs (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      head_ref TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      author TEXT,
      state TEXT NOT NULL,
      draft INTEGER NOT NULL DEFAULT 0,
      merged INTEGER NOT NULL DEFAULT 0,
      url TEXT NOT NULL,
      installation_id INTEGER,
      session_id TEXT,
      slack_ts TEXT,
      alerted_sha TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repo, number)
    );
    CREATE INDEX IF NOT EXISTS prs_head ON prs(repo, head_sha);
    CREATE TABLE IF NOT EXISTS checks (
      repo TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      conclusion TEXT,
      url TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repo, head_sha, kind, name)
    );
    CREATE TABLE IF NOT EXISTS session_branches (
      session_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      branch TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      PRIMARY KEY (session_id, repo, branch)
    );
    CREATE INDEX IF NOT EXISTS session_branches_branch ON session_branches(branch, repo);
    CREATE TABLE IF NOT EXISTS cards (
      id TEXT PRIMARY KEY,
      identifier TEXT NOT NULL,
      team_id TEXT NOT NULL,
      team_key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      url TEXT NOT NULL,
      state_id TEXT NOT NULL,
      state_name TEXT NOT NULL,
      state_type TEXT NOT NULL,
      assignee_id TEXT,
      assignee_name TEXT,
      labels TEXT NOT NULL DEFAULT '[]',
      branch_name TEXT,
      priority INTEGER,
      session_id TEXT,
      link_manual INTEGER NOT NULL DEFAULT 0,
      slack_ts TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      synced_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS cards_identifier ON cards(identifier);
    -- Status changes and other history, keyed by Linear's history entry id.
    CREATE TABLE IF NOT EXISTS card_events (
      id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      from_state TEXT,
      to_state TEXT,
      actor_id TEXT,
      actor_name TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS card_events_card ON card_events(card_id, at);
    CREATE TABLE IF NOT EXISTS card_comments (
      id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      user_id TEXT,
      user_name TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS card_comments_card ON card_comments(card_id, created_at);
    CREATE TABLE IF NOT EXISTS linear_states (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      team_key TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      position REAL NOT NULL
    );
    -- Why a card needs me (VCF-11): one row per occurrence, open until resolved.
    CREATE TABLE IF NOT EXISTS card_attention (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      key TEXT NOT NULL,
      detail TEXT,
      opened_at TEXT NOT NULL,
      resolved_at TEXT,
      resolved_why TEXT,
      slack_ts TEXT,
      UNIQUE (card_id, reason, key)
    );
    CREATE INDEX IF NOT EXISTS card_attention_open ON card_attention(resolved_at, card_id);
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS github_deliveries (
      id TEXT PRIMARY KEY,
      event TEXT NOT NULL,
      at TEXT NOT NULL
    );
  `);
  // Columns added after the first release of a table.
  const addColumns = (table: string, cols: Record<string, string>) => {
    const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(cols)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  };
  addColumns('prs', {
    additions: 'INTEGER',
    deletions: 'INTEGER',
    changed_files: 'INTEGER',
    head_seen_at: 'TEXT',
    alert_state: 'TEXT',
    link_manual: 'INTEGER NOT NULL DEFAULT 0',
  });
  addColumns('cards', { alert_ts: 'TEXT', alert_state: 'TEXT' });
  // Seed the branch history from sessions recorded before it existed.
  db.exec(`INSERT OR IGNORE INTO session_branches (session_id, repo, branch, seen_at)
           SELECT id, repo, branch, updated_at FROM sessions WHERE repo IS NOT NULL AND branch IS NOT NULL`);
  return db;
}

export type Db = ReturnType<typeof openDb>;

const now = () => new Date().toISOString();

export function makeStore(db: Db) {
  return {
    getSession(id: string) {
      return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    },
    listSessions() {
      return db
        .prepare("SELECT * FROM sessions ORDER BY (status = 'ended'), updated_at DESC LIMIT 200")
        .all() as unknown as SessionRow[];
    },
    sessionCount() {
      return (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
    },
    insertSession(s: Pick<SessionRow, 'id' | 'cwd' | 'repo' | 'branch' | 'title' | 'color' | 'status' | 'transcript_path' | 'permission_mode'>) {
      const t = now();
      db.prepare(
        `INSERT INTO sessions (id, cwd, repo, branch, title, color, status, transcript_path, permission_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(s.id, s.cwd, s.repo, s.branch, s.title, s.color, s.status, s.transcript_path, s.permission_mode, t, t);
    },
    updateSession(id: string, patch: Partial<Omit<SessionRow, 'id' | 'created_at' | 'updated_at'>>) {
      const keys = Object.keys(patch) as (keyof typeof patch)[];
      const sets = keys.map((k) => `${k} = ?`).concat('updated_at = ?');
      const values = keys.map((k) => (patch[k] ?? null) as string | number | null);
      db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values, now(), id);
    },
    addEvent(sessionId: string, event: string, summary: string | null) {
      db.prepare('INSERT INTO events (session_id, event, summary, at) VALUES (?, ?, ?, ?)').run(sessionId, event, summary, now());
    },
    recentEvents(sessionId: string, limit = 50) {
      return db
        .prepare('SELECT event, summary, at FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?')
        .all(sessionId, limit) as { event: string; summary: string | null; at: string }[];
    },
    insertApproval(a: Pick<ApprovalRow, 'id' | 'session_id' | 'tool_name' | 'tool_input'>) {
      db.prepare(
        "INSERT INTO approvals (id, session_id, tool_name, tool_input, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
      ).run(a.id, a.session_id, a.tool_name, a.tool_input, now());
    },
    getApproval(id: string) {
      return db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
    },
    pendingApprovals(sessionId?: string) {
      return (
        sessionId
          ? db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND session_id = ? ORDER BY created_at").all(sessionId)
          : db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at").all()
      ) as unknown as ApprovalRow[];
    },
    setApprovalSlackTs(id: string, ts: string) {
      db.prepare('UPDATE approvals SET slack_ts = ? WHERE id = ?').run(ts, id);
    },
    /** Returns true only if this call moved the approval out of 'pending' (first answer wins). */
    decideApproval(id: string, status: Exclude<ApprovalStatus, 'pending'>, via: string) {
      const r = db
        .prepare("UPDATE approvals SET status = ?, decided_via = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
        .run(status, via, now(), id);
      return r.changes === 1;
    },

    // ---- GitHub ----
    /** Records a webhook delivery ID. Returns false if it was already seen (a redelivery). */
    claimDelivery(id: string, event: string) {
      const r = db.prepare('INSERT OR IGNORE INTO github_deliveries (id, event, at) VALUES (?, ?, ?)').run(id, event, now());
      if (r.changes === 1 && Math.random() < 0.01) {
        db.prepare('DELETE FROM github_deliveries WHERE at < ?').run(new Date(Date.now() - 30 * 86_400_000).toISOString());
      }
      return r.changes === 1;
    },
    /** Inserts or refreshes a PR from GitHub. Keeps our own columns (session_id, slack_ts, alerted_sha). */
    upsertPr(
      p: Omit<PrRow, 'session_id' | 'slack_ts' | 'alerted_sha' | 'head_seen_at' | 'alert_state' | 'link_manual' | 'created_at' | 'updated_at'>,
    ) {
      const t = now();
      db.prepare(
        `INSERT INTO prs (repo, number, title, head_ref, head_sha, base_ref, author, state, draft, merged, url, installation_id,
                          additions, deletions, changed_files, head_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, number) DO UPDATE SET
           title = excluded.title, head_ref = excluded.head_ref, base_ref = excluded.base_ref,
           head_seen_at = CASE WHEN prs.head_sha = excluded.head_sha THEN COALESCE(prs.head_seen_at, excluded.head_seen_at) ELSE excluded.head_seen_at END,
           head_sha = excluded.head_sha,
           author = excluded.author, state = excluded.state, draft = excluded.draft, merged = excluded.merged, url = excluded.url,
           installation_id = COALESCE(excluded.installation_id, prs.installation_id),
           additions = COALESCE(excluded.additions, prs.additions), deletions = COALESCE(excluded.deletions, prs.deletions),
           changed_files = COALESCE(excluded.changed_files, prs.changed_files), updated_at = excluded.updated_at`,
      ).run(
        p.repo, p.number, p.title, p.head_ref, p.head_sha, p.base_ref, p.author, p.state, p.draft, p.merged, p.url, p.installation_id,
        p.additions, p.deletions, p.changed_files, t, t, t,
      );
    },
    touchPr(repo: string, number: number) {
      db.prepare('UPDATE prs SET updated_at = ? WHERE repo = ? AND number = ?').run(now(), repo, number);
    },
    getPr(repo: string, number: number) {
      return db.prepare('SELECT * FROM prs WHERE repo = ? AND number = ?').get(repo, number) as PrRow | undefined;
    },
    prsForSha(repo: string, sha: string) {
      return db.prepare('SELECT * FROM prs WHERE repo = ? AND head_sha = ?').all(repo, sha) as unknown as PrRow[];
    },
    listPrs(state: 'open' | 'all' = 'open') {
      return (
        state === 'open'
          ? db.prepare("SELECT * FROM prs WHERE state = 'open' ORDER BY updated_at DESC LIMIT 200").all()
          : db.prepare('SELECT * FROM prs ORDER BY updated_at DESC LIMIT 200').all()
      ) as unknown as PrRow[];
    },
    updatePr(repo: string, number: number, patch: Partial<Pick<PrRow, 'session_id' | 'slack_ts' | 'alerted_sha' | 'alert_state'>>) {
      const keys = Object.keys(patch) as (keyof typeof patch)[];
      if (!keys.length) return;
      const sets = keys.map((k) => `${k} = ?`).concat('updated_at = ?');
      db.prepare(`UPDATE prs SET ${sets.join(', ')} WHERE repo = ? AND number = ?`).run(...keys.map((k) => patch[k] ?? null), now(), repo, number);
    },
    upsertCheck(c: Omit<CheckRow, 'updated_at'>) {
      db.prepare(
        `INSERT INTO checks (repo, head_sha, kind, name, status, conclusion, url, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, head_sha, kind, name) DO UPDATE SET
           status = excluded.status, conclusion = excluded.conclusion, url = COALESCE(excluded.url, checks.url), updated_at = excluded.updated_at`,
      ).run(c.repo, c.head_sha, c.kind, c.name, c.status, c.conclusion, c.url, now());
    },
    /** Replaces what we know about a commit's checks with a fresh list from the API. */
    replaceChecks(repo: string, sha: string, checks: Omit<CheckRow, 'repo' | 'head_sha' | 'updated_at'>[]) {
      db.prepare("DELETE FROM checks WHERE repo = ? AND head_sha = ? AND kind != 'suite'").run(repo, sha);
      const ins = db.prepare(
        `INSERT OR REPLACE INTO checks (repo, head_sha, kind, name, status, conclusion, url, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of checks) ins.run(repo, sha, c.kind, c.name, c.status, c.conclusion, c.url, now());
    },
    /** Remembers that a session worked on this branch. Returns true the first time. */
    recordBranch(sessionId: string, repo: string, branch: string) {
      const t = now();
      const r = db.prepare('INSERT OR IGNORE INTO session_branches (session_id, repo, branch, seen_at) VALUES (?, ?, ?, ?)').run(sessionId, repo, branch, t);
      if (r.changes === 0) db.prepare('UPDATE session_branches SET seen_at = ? WHERE session_id = ? AND repo = ? AND branch = ?').run(t, sessionId, repo, branch);
      return r.changes === 1;
    },
    branchesFor(sessionId: string) {
      return db.prepare('SELECT repo, branch, seen_at FROM session_branches WHERE session_id = ? ORDER BY seen_at DESC').all(sessionId) as {
        repo: string;
        branch: string;
        seen_at: string;
      }[];
    },
    /** The Claude session that most recently worked on this repo and branch (repo matched case-insensitively). */
    sessionForBranch(repo: string, branch: string) {
      return db
        .prepare(
          `SELECT s.* FROM session_branches b JOIN sessions s ON s.id = b.session_id
           WHERE b.branch = ? AND lower(b.repo) = lower(?) ORDER BY b.seen_at DESC LIMIT 1`,
        )
        .get(branch, repo) as SessionRow | undefined;
    },
    /** Open PRs on a branch that have no workflow yet and weren't set by hand. */
    unlinkedPrsOnBranch(repo: string, branch: string) {
      return db
        .prepare(
          `SELECT * FROM prs WHERE lower(repo) = lower(?) AND head_ref = ? AND head_ref != base_ref
           AND session_id IS NULL AND link_manual = 0 AND state = 'open'`,
        )
        .all(repo, branch) as unknown as PrRow[];
    },
    prsForSession(sessionId: string) {
      return db.prepare('SELECT * FROM prs WHERE session_id = ? ORDER BY updated_at DESC LIMIT 50').all(sessionId) as unknown as PrRow[];
    },
    /** Sets a PR's workflow by hand (null = detached). Auto-linking won't change it again. */
    setPrSession(repo: string, number: number, sessionId: string | null) {
      const r = db.prepare('UPDATE prs SET session_id = ?, link_manual = 1, updated_at = ? WHERE repo = ? AND number = ?').run(sessionId, now(), repo, number);
      return r.changes === 1;
    },
    // ---- Linear ----
    getMeta(key: string) {
      return (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
    },
    setMeta(key: string, value: string) {
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
    },
    getCard(id: string) {
      return db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as CardRow | undefined;
    },
    getCardByIdentifier(identifier: string) {
      return db.prepare('SELECT * FROM cards WHERE identifier = ? COLLATE NOCASE').get(identifier) as CardRow | undefined;
    },
    /** Inserts or refreshes a card from Linear. Keeps our own columns (session_id, link_manual, slack_ts). */
    upsertCard(c: Omit<CardRow, 'session_id' | 'link_manual' | 'slack_ts' | 'alert_ts' | 'alert_state' | 'synced_at'>) {
      db.prepare(
        `INSERT INTO cards (id, identifier, team_id, team_key, title, description, url, state_id, state_name, state_type,
                            assignee_id, assignee_name, labels, branch_name, priority, created_at, updated_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           identifier = excluded.identifier, team_id = excluded.team_id, team_key = excluded.team_key, title = excluded.title,
           description = excluded.description, url = excluded.url, state_id = excluded.state_id, state_name = excluded.state_name,
           state_type = excluded.state_type, assignee_id = excluded.assignee_id, assignee_name = excluded.assignee_name,
           labels = excluded.labels, branch_name = excluded.branch_name, priority = excluded.priority,
           updated_at = excluded.updated_at, synced_at = excluded.synced_at`,
      ).run(
        c.id, c.identifier, c.team_id, c.team_key, c.title, c.description, c.url, c.state_id, c.state_name, c.state_type,
        c.assignee_id, c.assignee_name, c.labels, c.branch_name, c.priority, c.created_at, c.updated_at, now(),
      );
    },
    /** Forgets a team's cards and everything hanging off them. Returns how many cards. */
    deleteTeamCards(teamId: string) {
      const ids = (db.prepare('SELECT id FROM cards WHERE team_id = ?').all(teamId) as { id: string }[]).map((r) => r.id);
      for (const id of ids) {
        db.prepare('DELETE FROM card_events WHERE card_id = ?').run(id);
        db.prepare('DELETE FROM card_comments WHERE card_id = ?').run(id);
        db.prepare('DELETE FROM card_attention WHERE card_id = ?').run(id);
      }
      db.prepare('DELETE FROM cards WHERE team_id = ?').run(teamId);
      db.prepare('DELETE FROM linear_states WHERE team_id = ?').run(teamId);
      return ids.length;
    },
    deleteCard(id: string) {
      db.prepare('DELETE FROM cards WHERE id = ?').run(id);
    },
    /** Returns true if the event is new. */
    addCardEvent(e: CardEventRow) {
      const r = db
        .prepare('INSERT OR IGNORE INTO card_events (id, card_id, kind, from_state, to_state, actor_id, actor_name, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(e.id, e.card_id, e.kind, e.from_state, e.to_state, e.actor_id, e.actor_name, e.at);
      return r.changes === 1;
    },
    cardEvents(cardId: string, limit = 50) {
      return db.prepare('SELECT * FROM card_events WHERE card_id = ? ORDER BY at DESC LIMIT ?').all(cardId, limit) as unknown as CardEventRow[];
    },
    /** Inserts or updates a comment. Returns true if it is new. */
    upsertCardComment(c: CardCommentRow) {
      const existed = Boolean(db.prepare('SELECT 1 FROM card_comments WHERE id = ?').get(c.id));
      db
        .prepare(
          `INSERT INTO card_comments (id, card_id, user_id, user_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET body = excluded.body, user_name = excluded.user_name`,
        )
        .run(c.id, c.card_id, c.user_id, c.user_name, c.body, c.created_at);
      return !existed;
    },
    hasCardComment(id: string) {
      return Boolean(db.prepare('SELECT 1 FROM card_comments WHERE id = ?').get(id));
    },
    deleteCardComment(id: string) {
      db.prepare('DELETE FROM card_comments WHERE id = ?').run(id);
    },
    cardComments(cardId: string) {
      return db.prepare('SELECT * FROM card_comments WHERE card_id = ? ORDER BY created_at').all(cardId) as unknown as CardCommentRow[];
    },
    /** Open cards (not done or canceled), newest first. */
    listCards(opts: { open?: boolean } = { open: true }) {
      return db
        .prepare(
          `SELECT * FROM cards ${opts.open ? "WHERE state_type NOT IN ('completed', 'canceled')" : ''} ORDER BY updated_at DESC LIMIT 500`,
        )
        .all() as unknown as CardRow[];
    },
    /** Sets a card's workflow. manual = you chose it (auto-linking leaves it alone afterwards). */
    setCardSession(id: string, sessionId: string | null, manual: boolean) {
      const r = db.prepare('UPDATE cards SET session_id = ?, link_manual = ? WHERE id = ?').run(sessionId, manual ? 1 : 0, id);
      return r.changes === 1;
    },
    setCardAlert(id: string, ts: string | null, state: string | null) {
      db.prepare('UPDATE cards SET alert_ts = ?, alert_state = ? WHERE id = ?').run(ts, state, id);
    },
    setCardSlackTs(id: string, ts: string | null) {
      db.prepare('UPDATE cards SET slack_ts = ? WHERE id = ?').run(ts, id);
    },
    cardsForSession(sessionId: string) {
      return db.prepare('SELECT * FROM cards WHERE session_id = ? ORDER BY updated_at DESC LIMIT 100').all(sessionId) as unknown as CardRow[];
    },
    cardByBranchName(branch: string) {
      return db.prepare('SELECT * FROM cards WHERE lower(branch_name) = lower(?)').get(branch) as CardRow | undefined;
    },
    /** The session that most recently worked on this branch, in any repo. */
    latestSessionOnBranch(branch: string) {
      return db
        .prepare(
          `SELECT b.session_id, b.branch AS text, b.seen_at AS at FROM session_branches b JOIN sessions s ON s.id = b.session_id
           WHERE lower(b.branch) = lower(?) ORDER BY b.seen_at DESC LIMIT 1`,
        )
        .get(branch) as Mention | undefined;
    },
    /**
     * Places a card identifier may appear, newest first: branch names, prompts, and titles or
     * branches of PRs that have a workflow. `needle` is lower-case; callers check word boundaries.
     */
    mentions(where: 'branch' | 'prompt' | 'pr', needle: string) {
      const like = `%${needle.toLowerCase()}%`;
      const sql = {
        branch: `SELECT b.session_id, b.branch AS text, b.seen_at AS at FROM session_branches b JOIN sessions s ON s.id = b.session_id
                 WHERE lower(b.branch) LIKE ? ORDER BY b.seen_at DESC LIMIT 50`,
        prompt: `SELECT e.session_id, e.summary AS text, e.at FROM events e JOIN sessions s ON s.id = e.session_id
                 WHERE e.event = 'UserPromptSubmit' AND lower(e.summary) LIKE ? ORDER BY e.id DESC LIMIT 50`,
        pr: `SELECT p.session_id, p.title || ' ' || p.head_ref AS text, p.updated_at AS at FROM prs p JOIN sessions s ON s.id = p.session_id
             WHERE lower(p.title) LIKE ?1 OR lower(p.head_ref) LIKE ?1 ORDER BY p.updated_at DESC LIMIT 50`,
      }[where];
      return db.prepare(sql).all(like) as unknown as Mention[];
    },
    /** Opens an attention reason. Returns the row, or null if this occurrence was seen before. */
    openAttention(a: Pick<AttentionRow, 'card_id' | 'reason' | 'key' | 'detail'>) {
      const r = db
        .prepare('INSERT OR IGNORE INTO card_attention (card_id, reason, key, detail, opened_at) VALUES (?, ?, ?, ?, ?)')
        .run(a.card_id, a.reason, a.key, a.detail, now());
      return r.changes === 1 ? (db.prepare('SELECT * FROM card_attention WHERE id = ?').get(r.lastInsertRowid) as unknown as AttentionRow) : null;
    },
    /** After the alert went out: its message, and the time it counts from. */
    setAttentionSent(id: number, slackTs: string | null) {
      db.prepare('UPDATE card_attention SET slack_ts = ?, opened_at = ? WHERE id = ?').run(slackTs, now(), id);
    },
    resolveAttention(id: number, why: string) {
      db.prepare('UPDATE card_attention SET resolved_at = ?, resolved_why = ? WHERE id = ? AND resolved_at IS NULL').run(now(), why, id);
    },
    openAttentionFor(cardId: string) {
      return db.prepare('SELECT * FROM card_attention WHERE card_id = ? AND resolved_at IS NULL ORDER BY id').all(cardId) as unknown as AttentionRow[];
    },
    allOpenAttention() {
      return db.prepare('SELECT * FROM card_attention WHERE resolved_at IS NULL ORDER BY id').all() as unknown as AttentionRow[];
    },
    /** PRs whose title or branch contain `needle` (lower-case); callers check word boundaries. */
    prsNaming(needle: string) {
      const like = `%${needle.toLowerCase()}%`;
      return db
        .prepare('SELECT * FROM prs WHERE lower(title) LIKE ?1 OR lower(head_ref) LIKE ?1 ORDER BY updated_at DESC LIMIT 20')
        .all(like) as unknown as PrRow[];
    },
    replaceLinearStates(teamId: string, teamKey: string, states: { id: string; name: string; type: string; position: number }[]) {
      db.prepare('DELETE FROM linear_states WHERE team_id = ?').run(teamId);
      const ins = db.prepare('INSERT OR REPLACE INTO linear_states (id, team_id, team_key, name, type, position) VALUES (?, ?, ?, ?, ?, ?)');
      for (const s of states) ins.run(s.id, teamId, teamKey, s.name, s.type, s.position);
    },
    linearStates(teamKey?: string) {
      return (
        teamKey
          ? db.prepare('SELECT * FROM linear_states WHERE team_key = ? ORDER BY position').all(teamKey)
          : db.prepare('SELECT * FROM linear_states ORDER BY team_key, position').all()
      ) as { id: string; team_id: string; team_key: string; name: string; type: string; position: number }[];
    },
    checksFor(repo: string, sha: string) {
      return db.prepare('SELECT * FROM checks WHERE repo = ? AND head_sha = ? ORDER BY kind, name').all(repo, sha) as unknown as CheckRow[];
    },
  };
}

export type Store = ReturnType<typeof makeStore>;
