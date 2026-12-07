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
  `);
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
  };
}

export type Store = ReturnType<typeof makeStore>;
