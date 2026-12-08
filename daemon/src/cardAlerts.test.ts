import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.VCF_DATA_DIR = mkdtempSync(join(tmpdir(), 'vcf-card-alerts-'));

const { makeStore, openDb } = await import('./db.ts');
const { alertsOn, createCardAlerts, parseAlertStates } = await import('./cardAlerts.ts');

type Ev = { id: string; card_id: string; kind: string; from_state: string | null; to_state: string | null; actor_id: string | null; actor_name: string | null; at: string };

function setup(opts: { ownMoves?: boolean; spec?: string } = {}) {
  const store = makeStore(openDb(':memory:'));
  store.setMeta('linear_viewer_id', 'u-me');
  const log: { op: 'thread' | 'post' | 'update'; ts: string; text: string }[] = [];
  let n = 0;
  const alerts = createCardAlerts({
    store,
    postInSession: async (_s, msg) => {
      const ts = `t${++n}`;
      log.push({ op: 'thread', ts, text: msg.text });
      return ts;
    },
    post: async (msg) => {
      const ts = `t${++n}`;
      log.push({ op: 'post', ts, text: msg.text });
      return ts;
    },
    update: async (ts, msg) => void log.push({ op: 'update', ts, text: msg.text }),
    states: parseAlertStates(opts.spec ?? 'Ready,In Review'),
    ownMoves: opts.ownMoves ?? false,
  });
  const nowIso = () => new Date().toISOString();
  let seq = 0;
  /** Puts the card in `state` and reports the move to the alerts, as the sync would. */
  const move = async (to: string, from: string | null, actor = 'u-other', extra: { type?: string; team?: string; at?: string; assignee?: string | null } = {}) => {
    const created = !store.getCard('c1');
    store.upsertCard({
      id: 'c1', identifier: `${extra.team ?? 'VCF'}-10`, team_id: 't1', team_key: extra.team ?? 'VCF', title: 'Card alerts', description: null,
      url: 'https://linear.app/x/issue/VCF-10', state_id: `s-${to}`, state_name: to, state_type: extra.type ?? 'unstarted',
      assignee_id: extra.assignee === undefined ? 'u-me' : extra.assignee, assignee_name: 'Me', labels: '[]', branch_name: null, priority: 0,
      created_at: nowIso(), updated_at: nowIso(),
    });
    const ev: Ev = { id: `h${++seq}:state`, card_id: 'c1', kind: 'state', from_state: from, to_state: to, actor_id: actor, actor_name: actor === 'u-me' ? 'Me' : 'Other', at: extra.at ?? nowIso() };
    await alerts.onCardChange({ card: store.getCard('c1')!, created, newEvents: from === null ? [] : [ev], newComments: [], quiet: false, creator: { id: actor, name: 'Creator' } });
  };
  return { store, alerts, log, move };
}

test('parseAlertStates reads defaults and per-team overrides', () => {
  const s = parseAlertStates('Ready, In Review ,M2C:Ready for QA|Review');
  assert.deepEqual(s.defaults, ['ready', 'in review']);
  assert.deepEqual(s.teams, { M2C: ['ready for qa', 'review'] });
  assert.ok(alertsOn(s, 'VCF', 'in review'));
  assert.ok(alertsOn(s, 'm2c', 'Ready for QA'));
  assert.ok(!alertsOn(s, 'M2C', 'Ready'));
});

test("someone else's move into Ready alerts once; moving on edits that message", async () => {
  const { store, log, move } = setup();
  await move('In Progress', 'Backlog');
  assert.equal(log.length, 0);
  await move('Ready', 'In Progress');
  assert.deepEqual(log.map((l) => l.op), ['post']);
  assert.match(log[0].text, /VCF-10 is Ready/);
  assert.equal(store.getCard('c1')!.alert_ts, 't1');
  await move('Done', 'Ready', 'u-other', { type: 'completed' });
  assert.deepEqual(log.map((l) => l.op), ['post', 'update']);
  assert.equal(log[1].ts, 't1');
  assert.match(log[1].text, /moved on to Done/);
  // Seeing the same state again edits nothing.
  await alertsAgain(store, log);
});

async function alertsAgain(store: ReturnType<typeof setup>['store'], log: ReturnType<typeof setup>['log']) {
  assert.equal(store.getCard('c1')!.alert_state, 'Done');
  assert.equal(log.length, 2);
}

test('a second alerting move posts again (notifies) and retires the first', async () => {
  const { log, move } = setup();
  await move('Ready', 'Backlog');
  await move('In Review', 'Ready');
  assert.deepEqual(log.map((l) => `${l.op}:${l.ts}`), ['post:t1', 'update:t1', 'post:t2']);
});

test('my own moves are quiet unless ownMoves is on, but still edit an existing alert', async () => {
  const quiet = setup();
  await quiet.move('Ready', 'Backlog', 'u-me');
  assert.equal(quiet.log.length, 0);
  await quiet.move('In Progress', 'Ready', 'u-other');
  await quiet.move('In Review', 'In Progress', 'u-me');
  assert.equal(quiet.log.length, 0);

  const loud = setup({ ownMoves: true });
  await loud.move('Ready', 'Backlog', 'u-me');
  assert.equal(loud.log.length, 1);

  const edited = setup();
  await edited.move('Ready', 'Backlog', 'u-other');
  await edited.move('In Review', 'Ready', 'u-me');
  assert.deepEqual(edited.log.map((l) => l.op), ['post', 'update']);
});

test('a card created straight into Ready alerts, by its creator', async () => {
  const other = setup();
  await other.move('Ready', null, 'u-other');
  assert.equal(other.log.length, 1);
  const mine = setup();
  await mine.move('Ready', null, 'u-me');
  assert.equal(mine.log.length, 0);
});

test('old moves (catching up after downtime) and quiet syncs do not alert', async () => {
  const { alerts, log, move, store } = setup();
  await move('Ready', 'Backlog', 'u-other', { at: new Date(Date.now() - 3 * 3600_000).toISOString() });
  assert.equal(log.length, 0);
  await alerts.onCardChange({ card: store.getCard('c1')!, created: false, newEvents: [], newComments: [], quiet: true, creator: null });
  assert.equal(log.length, 0);
});

test('a linked card alerts in its workflow thread; team overrides pick the statuses', async () => {
  const { store, log, move } = setup({ spec: 'Ready,M2C:Ready for QA' });
  await move('Backlog', 'Triage', 'u-other', { team: 'M2C' });
  store.insertSession({ id: 's1', cwd: 'C:/x', repo: null, branch: null, title: 's1', color: 2, status: 'working', transcript_path: null, permission_mode: null });
  store.setCardSession('c1', 's1', false);
  await move('Ready', 'Backlog', 'u-other', { team: 'M2C' });
  assert.equal(log.length, 0);
  await move('Ready for QA', 'Ready', 'u-other', { team: 'M2C' });
  assert.deepEqual(log.map((l) => l.op), ['thread']);
  assert.ok(store.recentEvents('s1').some((e) => e.summary === 'M2C-10 moved to Ready for QA'));
});

test("a teammate's card (not assigned to me, no workflow) never alerts", async () => {
  const { log, move } = setup();
  await move('Ready', 'Backlog', 'u-other', { assignee: 'u-pat' });
  await move('In Review', 'Ready', 'u-other', { assignee: null });
  assert.equal(log.length, 0);
});
