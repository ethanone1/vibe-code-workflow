import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.VCF_DATA_DIR = mkdtempSync(join(tmpdir(), 'vcf-linear-'));

const { makeStore, openDb } = await import('./db.ts');
const { createLinearSync, historyToEvents, verifyLinearSignature } = await import('./linear.ts');
const { publicApp } = await import('./server.ts');
const { createWorkflow } = await import('./workflow.ts');

type Issue = import('./linear.ts').LinearIssue;
type Change = import('./linear.ts').CardChange;

const SECRET = 'linear-secret';
const TEAM = { id: 't-vcf', key: 'VCF', name: 'Vibe Code Flow', states: { nodes: [
  { id: 's-ready', name: 'Ready', type: 'unstarted', position: 1 },
  { id: 's-prog', name: 'In Progress', type: 'started', position: 2 },
  { id: 's-done', name: 'Done', type: 'completed', position: 3 },
] } };
const OTHER = { ...TEAM, id: 't-other', key: 'OTH', states: { nodes: TEAM.states.nodes.map((s) => ({ ...s, id: `oth-${s.id}` })) } };

const issue = (over: Partial<Issue> = {}): Issue => ({
  id: 'i1',
  identifier: 'VCF-8',
  title: 'Linear webhook receiver',
  description: 'Body',
  url: 'https://linear.app/x/issue/VCF-8',
  branchName: 'me/vcf-8-linear-webhook',
  priority: 0,
  createdAt: '2026-12-07T10:00:00.000Z',
  updatedAt: '2026-12-07T10:00:00.000Z',
  team: { id: 't-vcf', key: 'VCF' },
  state: { id: 's-ready', name: 'Ready', type: 'unstarted' },
  assignee: { id: 'u-me', name: 'Me' },
  creator: { id: 'u-other', name: 'Other' },
  labels: { nodes: [] },
  history: { nodes: [] },
  comments: { nodes: [] },
  ...over,
});

/** A fake Linear API: answers the queries the sync makes. */
function fakeLinear(state: { issues: Issue[]; teams?: (typeof TEAM)[] }) {
  const calls: string[] = [];
  const gql = async <T,>(query: string, vars?: Record<string, unknown>): Promise<T> => {
    calls.push(query.trim().split(/\s+/).slice(0, 4).join(' '));
    if (query.includes('viewer')) return { viewer: { id: 'u-me', name: 'Me', teams: { nodes: state.teams ?? [TEAM, OTHER] } } } as T;
    if (query.includes('teams(filter')) {
      const keys = vars!.keys as string[];
      return { teams: { nodes: (state.teams ?? [TEAM, OTHER]).filter((t) => keys.includes(t.key)) } } as T;
    }
    if (query.includes('issue(id')) return { issue: state.issues.find((i) => i.id === vars!.id) ?? null } as T;
    if (query.includes('issues(filter')) {
      const f = vars!.filter as { updatedAt?: { gt: string }; state?: unknown; team: { id: { in: string[] } } };
      const nodes = state.issues.filter(
        (i) => f.team.id.in.includes(i.team.id) && (!f.updatedAt || i.updatedAt > f.updatedAt.gt) && (!f.state || !['completed', 'canceled'].includes(i.state.type)),
      );
      return { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } as T;
    }
    throw new Error(`unexpected query ${query}`);
  };
  return { gql, calls };
}

function setup(opts: { teams?: string[]; issues?: Issue[] } = {}) {
  const store = makeStore(openDb(':memory:'));
  const state = { issues: opts.issues ?? [issue()] };
  const fake = fakeLinear(state);
  const changes: Change[] = [];
  const sync = createLinearSync({ store, gql: fake.gql, teams: opts.teams ?? [], onChange: (c) => void changes.push(c), log: () => {} });
  return { store, state, sync, changes, calls: fake.calls };
}

test('Linear signature: right HMAC and a fresh timestamp only', () => {
  const body = '{"a":1}';
  const sig = createHmac('sha256', SECRET).update(body).digest('hex');
  const now = 1_800_000_000_000;
  assert.equal(verifyLinearSignature(body, sig, SECRET, now - 5_000, now), true);
  assert.equal(verifyLinearSignature(body, sig, SECRET, now - 61_000, now), false, 'too old');
  assert.equal(verifyLinearSignature(body, sig, SECRET, undefined, now), false, 'no timestamp');
  assert.equal(verifyLinearSignature(body + ' ', sig, SECRET, now, now), false, 'body changed');
  assert.equal(verifyLinearSignature(body, sig, '', now, now), false, 'no secret');
});

test('history becomes status and label events', () => {
  const ev = historyToEvents({
    id: 'i1',
    history: { nodes: [
      { id: 'h2', createdAt: '2026-12-07T11:00:00Z', actor: { id: 'u2', name: 'Pat' }, fromState: { name: 'In Progress' }, toState: { name: 'In Review' }, addedLabels: null, removedLabels: null },
      { id: 'h1', createdAt: '2026-12-07T10:00:00Z', actor: null, fromState: null, toState: null, addedLabels: [{ name: 'needs-input' }], removedLabels: [] },
      { id: 'h3', createdAt: '2026-12-07T12:00:00Z', actor: null, fromState: null, toState: null, addedLabels: null, removedLabels: null },
    ] },
  });
  assert.deepEqual(ev.map((e) => [e.kind, e.from_state, e.to_state, e.actor_name]), [
    ['label_added', null, 'needs-input', null],
    ['state', 'In Progress', 'In Review', 'Pat'],
  ]);
});

test('init learns me, my teams and their statuses; LINEAR_TEAMS narrows it', async () => {
  const all = setup();
  const r = await all.sync.init();
  assert.deepEqual(r.teams, ['VCF', 'OTH']);
  assert.equal(all.store.getMeta('linear_viewer_id'), 'u-me');
  assert.deepEqual(all.store.linearStates('VCF').map((s) => s.name), ['Ready', 'In Progress', 'Done']);

  const one = setup({ teams: ['vcf'] });
  assert.deepEqual((await one.sync.init()).teams, ['VCF']);
  assert.equal(one.sync.watches('t-other'), false);
});

test('backfill copies open cards quietly, once', async () => {
  const t = setup({ issues: [issue(), issue({ id: 'i2', identifier: 'VCF-2', state: { id: 's-done', name: 'Done', type: 'completed' } })] });
  await t.sync.init();
  await t.sync.backfill();
  assert.deepEqual(t.store.listCards().map((c) => c.identifier), ['VCF-8']);
  assert.ok(t.changes.every((c) => c.quiet));
  await t.sync.backfill();
  assert.equal(t.changes.length, 1, 'second backfill does nothing');
});

test('poll picks up a status move and a new comment, and reports them once', async () => {
  const t = setup();
  await t.sync.init();
  await t.sync.backfill();
  t.changes.length = 0;

  t.state.issues[0] = issue({
    updatedAt: '2099-01-01T00:00:00.000Z',
    state: { id: 's-prog', name: 'In Progress', type: 'started' },
    history: { nodes: [{ id: 'h9', createdAt: '2099-01-01T00:00:00Z', actor: { id: 'u2', name: 'Pat' }, fromState: { name: 'Ready' }, toState: { name: 'In Progress' }, addedLabels: null, removedLabels: null }] },
    comments: { nodes: [{ id: 'c1', body: 'Ping @Me', createdAt: '2099-01-01T00:00:00Z', user: { id: 'u2', name: 'Pat' } }] },
  });
  await t.sync.poll();
  assert.equal(t.changes.length, 1);
  const ch = t.changes[0];
  assert.equal(ch.quiet, false);
  assert.equal(ch.card.state_name, 'In Progress');
  assert.deepEqual(ch.newEvents.map((e) => `${e.from_state}->${e.to_state} by ${e.actor_name}`), ['Ready->In Progress by Pat']);
  assert.deepEqual(ch.newComments.map((c) => c.body), ['Ping @Me']);
  assert.equal(t.store.cardComments('i1').length, 1);

  await t.sync.poll();
  assert.equal(t.changes.length, 1, 'nothing new on the next poll');
});

test('cards in teams I do not watch are ignored', async () => {
  const t = setup({ teams: ['VCF'], issues: [issue({ id: 'x', identifier: 'OTH-1', team: { id: 't-other', key: 'OTH' } })] });
  await t.sync.init();
  await t.sync.refreshIssue('x');
  assert.equal(t.store.getCard('x'), undefined);
});

// ---- Webhook route ----

function app(t: ReturnType<typeof setup>, secret = SECRET) {
  return publicApp(t.store, createWorkflow(t.store, { holdSeconds: 1 }), { linear: { sync: t.sync, webhookSecret: secret } });
}

function send(a: ReturnType<typeof app>, body: Record<string, unknown>, opts: { sig?: string; delivery?: string } = {}) {
  const raw = JSON.stringify({ webhookTimestamp: Date.now(), ...body });
  return a.request('/linear/webhook', {
    method: 'POST',
    body: raw,
    headers: {
      'content-type': 'application/json',
      'linear-delivery': opts.delivery ?? crypto.randomUUID(),
      'linear-signature': opts.sig ?? createHmac('sha256', SECRET).update(raw).digest('hex'),
    },
  });
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test('webhook: a signed Issue update re-reads the card from Linear', async () => {
  const t = setup();
  await t.sync.init();
  const a = app(t);
  const res = await send(a, { action: 'update', type: 'Issue', data: { id: 'i1', teamId: 't-vcf' } });
  assert.equal(res.status, 200);
  await settle();
  assert.equal(t.store.getCard('i1')!.identifier, 'VCF-8');
});

test('webhook: a comment re-reads its card; removing it deletes the comment', async () => {
  const t = setup({ issues: [issue({ comments: { nodes: [{ id: 'c1', body: 'hi', createdAt: '2026-12-07T10:00:00Z', user: null }] } })] });
  await t.sync.init();
  const a = app(t);
  await send(a, { action: 'create', type: 'Comment', data: { id: 'c1', issueId: 'i1' } });
  await settle();
  assert.equal(t.store.cardComments('i1').length, 1);
  await send(a, { action: 'remove', type: 'Comment', data: { id: 'c1', issueId: 'i1' } });
  await settle();
  assert.equal(t.store.cardComments('i1').length, 0);
});

test('webhook: rejects bad signatures and stale timestamps, drops redeliveries', async () => {
  const t = setup();
  await t.sync.init();
  const a = app(t);
  assert.equal((await send(a, { action: 'update', type: 'Issue', data: { id: 'i1' } }, { sig: '0'.repeat(64) })).status, 401);
  const stale = JSON.stringify({ webhookTimestamp: Date.now() - 120_000, action: 'update', type: 'Issue', data: { id: 'i1' } });
  const r = await a.request('/linear/webhook', {
    method: 'POST',
    body: stale,
    headers: { 'linear-signature': createHmac('sha256', SECRET).update(stale).digest('hex') },
  });
  assert.equal(r.status, 401);
  await send(a, { action: 'update', type: 'Issue', data: { id: 'i1' } }, { delivery: 'd1' });
  const again = await send(a, { action: 'update', type: 'Issue', data: { id: 'i1' } }, { delivery: 'd1' });
  assert.deepEqual(await again.json(), { ok: true, duplicate: true });
});

test('webhook: off (503) when no secret is set, so polling is the feed', async () => {
  const t = setup();
  const res = await send(app(t, ''), { action: 'update', type: 'Issue', data: { id: 'i1' } });
  assert.equal(res.status, 503);
});

test('GET /api/cards lists open cards with labels parsed', async () => {
  const t = setup({ issues: [issue({ labels: { nodes: [{ name: 'needs-input' }] } })] });
  await t.sync.init();
  await t.sync.backfill();
  const list = (await (await app(t).request('/api/cards')).json()) as { identifier: string; labels: string[] }[];
  assert.deepEqual(list.map((c) => [c.identifier, c.labels]), [['VCF-8', ['needs-input']]]);
  const one = await app(t).request('/api/cards/vcf-8');
  assert.equal(one.status, 200);
});
