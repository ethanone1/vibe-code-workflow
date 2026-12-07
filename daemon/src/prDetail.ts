import type { PrRow } from './db.ts';
import { githubApi } from './github.ts';

export interface PrFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  /** Unified diff. Missing for binary files and very large diffs. */
  patch?: string;
}

export interface PrComment {
  user: string;
  body: string;
  created_at: string;
  url: string;
  /** Review comments only. */
  path?: string;
  line?: number | null;
  /** Reviews only: APPROVED, CHANGES_REQUESTED, COMMENTED. */
  state?: string;
}

export interface PrDetail {
  body: string;
  files: PrFile[];
  /** True when GitHub's file list was cut off (it returns at most 3000 files). */
  filesTruncated: boolean;
  reviews: PrComment[];
  reviewComments: PrComment[];
  comments: PrComment[];
  fetchedAt: string;
}

type GhUser = { login: string } | null;
type GhComment = { user: GhUser; body: string | null; created_at: string; html_url: string };

const login = (u: GhUser) => u?.login ?? 'ghost';

/** Files change only with the head commit; comments and reviews change any time, so refresh them often. */
const fileCache = new Map<string, { files: PrFile[]; truncated: boolean }>();
const talkCache = new Map<string, { at: number; value: Pick<PrDetail, 'reviews' | 'reviewComments' | 'comments' | 'body'> }>();
const TALK_TTL_MS = 30_000;

async function pages<T>(path: string, installationId: number, max = 10) {
  const out: T[] = [];
  for (let page = 1; page <= max; page++) {
    const batch = await githubApi<T[]>(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, { installationId });
    out.push(...batch);
    if (batch.length < 100) return { items: out, truncated: false };
  }
  return { items: out, truncated: true };
}

export async function fetchPrDetail(pr: PrRow): Promise<PrDetail> {
  if (!pr.installation_id) throw new Error('This PR came without a GitHub App installation, so the daemon cannot read it.');
  const inst = pr.installation_id;
  const base = `/repos/${pr.repo}`;
  const key = `${pr.repo}#${pr.number}`;

  const fileKey = `${key}@${pr.head_sha}`;
  let files = fileCache.get(fileKey);
  if (!files) {
    const list = await pages<PrFile>(`${base}/pulls/${pr.number}/files`, inst, 30);
    files = {
      files: list.items.map((f) => ({
        filename: f.filename,
        previous_filename: f.previous_filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        changes: f.changes,
        patch: f.patch,
      })),
      truncated: list.truncated,
    };
    for (const k of fileCache.keys()) if (k.startsWith(`${key}@`)) fileCache.delete(k);
    fileCache.set(fileKey, files);
  }

  let talk = talkCache.get(key);
  if (!talk || Date.now() - talk.at > TALK_TTL_MS) {
    const [head, reviews, reviewComments, comments] = await Promise.all([
      githubApi<{ body: string | null }>(`${base}/pulls/${pr.number}`, { installationId: inst }),
      pages<GhComment & { state: string; submitted_at: string | null }>(`${base}/pulls/${pr.number}/reviews`, inst, 3),
      pages<GhComment & { path: string; line: number | null; original_line: number | null }>(`${base}/pulls/${pr.number}/comments`, inst, 3),
      pages<GhComment>(`${base}/issues/${pr.number}/comments`, inst, 3),
    ]);
    talk = {
      at: Date.now(),
      value: {
        body: head.body ?? '',
        // A review with no text that only comments is noise (its line comments are listed separately).
        reviews: reviews.items
          .filter((r) => r.body || r.state !== 'COMMENTED')
          .map((r) => ({ user: login(r.user), body: r.body ?? '', created_at: r.submitted_at ?? r.created_at, url: r.html_url, state: r.state })),
        reviewComments: reviewComments.items.map((c) => ({
          user: login(c.user),
          body: c.body ?? '',
          created_at: c.created_at,
          url: c.html_url,
          path: c.path,
          line: c.line ?? c.original_line,
        })),
        comments: comments.items.map((c) => ({ user: login(c.user), body: c.body ?? '', created_at: c.created_at, url: c.html_url })),
      },
    };
    talkCache.set(key, talk);
  }

  return { ...talk.value, files: files.files, filesTruncated: files.truncated, fetchedAt: new Date().toISOString() };
}
