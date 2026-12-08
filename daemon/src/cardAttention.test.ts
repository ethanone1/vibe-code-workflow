import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.VCF_DATA_DIR = mkdtempSync(join(tmpdir(), 'vcf-attention-'));

const { makeStore, openDb } = await import('./db.ts');
const { parseAlertStates } = await import('./cardAlerts.ts');
const { createCardAttention, mentionsMe } = await import('./cardAttention.ts');

const H = 3600_000;

function setup(opts: { staleHours?: number } = {}) {
  const store = makeStore(openDb(':memory:'));
  store.setMeta('linear_viewer_id', 'u-me');
  store.setMeta('linear_viewer_handle', 'egranger');
  store.setMeta('linear_viewer_url', 'https://linear.app/x/profiles/egranger');
  const log: { op: 'thread' | 'post' | 'update'; ts: string; text: string }[] = [];
  let n = 0;
  let clock = Date.now();
  const att = createCardAttention({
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
    working: parseAlertStates('In Progress'),
    needsInputLabel: 'needs-input',
    staleHours: opts.staleHours ?? 24,
    now: () => clock,
  });
  const iso = (t = clock) => new Date(t).toISOString();
  const card = (state = 'In Progress', labels: string[] = [], updated = iso(), assignee: string | null = 'u-me') => {
    store.upsertCard({
      id: 'c1', identifier: 'VCF-11', team_id: 't1', team_key: 'VCF', title: 'Attention', description: null,
      url: 'https://linear.app/x/issue/VCF-11', state_id: `s-${state}`, state_name: state, state_type: state === 'Done' ? 'completed' : 'started',
      assignee_id: assignee, assignee_name: null, labels: JSON.stringify(labels), branch_name: null, priority: 0,
      created_at: iso(clock - 100 * H), updated_at: updated,
    });
    return store.getCard('c1')!;
  };
  let seq = 0;
  const comment = (user: string, body: string) => {
    const row = { id: `cm${++seq}`, card_id: 'c1', user_id: user, user_name: user === 'u-me' ? 'Me' : 'Pat', body, created_at: iso() };
    store.upsertCardComment(row);
    return row;
  };
  const change = (c: ReturnType<typeof card>, extra: { comments?: ReturnType<typeof comment>[]; events?: Parameters<typeof store.addCardEvent>[0][]; quiet?: boolean } = {}) =>
    att.onCardChange({ card: c, created: false, newEvents: extra.events ?? [], newComments: extra.comments ?? [], quiet: extra.quiet ?? false, creator: null });
  const labelEvent = (kind: 'label_added' | 'label_removed', name = 'needs-input') => {
    const e = { id: `h${++seq}:${kind === 'label_added' ? '+' : '-'}${name}`, card_id: 'c1', kind, from_state: null, to_state: name, actor_id: 'u-pat', actor_name: 'Pat', at: iso() };
    store.addCardEvent(e);
    return e;
  };
  return { store, att, log, card, comment, change, labelEvent, tick: (ms: number) => (clock += ms), iso };
}

test('mentionsMe matches @handle, my profile link or my id, not look-alikes', () => {
  const me = { id: 'u-me', handle: 'egranger', url: 'https://linear.app/x/profiles/egranger' };
  assert.ok(mentionsMe('@egranger can you look?', me));
  assert.ok(mentionsMe('cc @EGranger.', me));
  assert.ok(mentionsMe('see [Ethan](https://linear.app/x/profiles/egranger)', me));
  assert.ok(mentionsMe('<user id="u-me" />', me));
  assert.ok(!mentionsMe('@egranger2 please', me));
  assert.ok(!mentionsMe('mail egranger@example.com', me));
  assert.ok(!mentionsMe('egranger without at', me));
});

test('a mention alerts once and resolves when I reply', async () => {
  const { store, log, card, comment, change, tick } = setup();
  const c = card();
  const m = comment('u-pat', 'Hey @egranger, which way?');
  await change(c, { comments: [m] });
  await change(c, { comments: [m] }); // a redelivery
  assert.deepEqual(log.map((l) => l.op), ['post']);
  assert.match(log[0].text, /VCF-11 needs you: Mentioned you/);
  tick(1000);
  const other = comment('u-pat', 'still there?');
  await change(c, { comments: [other] });
  assert.equal(store.openAttentionFor('c1').length, 1);
  tick(1000);
  const reply = comment('u-me', 'This way.');
  await change(c, { comments: [reply] });
  assert.equal(store.openAttentionFor('c1').length, 0);
  assert.deepEqual(log.map((l) => l.op), ['post', 'update']);
  assert.match(log[1].text, /resolved \(you replied\)/);
});

test('my own comments, old comments, quiet syncs and cards not In Progress do not alert', async () => {
  const { log, card, comment, change, tick } = setup();
  await change(card(), { comments: [comment('u-me', '@egranger note to self')] });
  const old = comment('u-pat', '@egranger old news');
  tick(3 * H);
  await change(card(), { comments: [old] });
  await change(card(), { comments: [comment('u-pat', '@egranger backfill')], quiet: true });
  await change(card('Ready'), { comments: [comment('u-pat', '@egranger not started')] });
  assert.equal(log.length, 0);
});

test('the needs-input label alerts, and removing it resolves', async () => {
  const { store, log, card, change, labelEvent } = setup();
  const added = labelEvent('label_added');
  await change(card('In Progress', ['needs-input']), { events: [added] });
  assert.equal(log.length, 1);
  assert.match(log[0].text, /Needs your input/);
  await change(card('In Progress', []), { events: [labelEvent('label_removed')] });
  assert.equal(store.openAttentionFor('c1').length, 0);
  assert.match(log[1].text, /needs-input removed/);
  // Another label doesn't alert.
  await change(card('In Progress', ['bug']), { events: [labelEvent('label_added', 'bug')] });
  assert.equal(log.length, 2);
});

test('leaving In Progress resolves everything open', async () => {
  const { store, log, card, comment, change, labelEvent } = setup();
  await change(card('In Progress', ['needs-input']), { events: [labelEvent('label_added')], comments: [comment('u-pat', '@egranger ?')] });
  assert.equal(store.openAttentionFor('c1').length, 2);
  await change(card('Done', ['needs-input']));
  assert.equal(store.openAttentionFor('c1').length, 0);
  assert.equal(log.filter((l) => l.op === 'update' && /moved to Done/.test(l.text)).length, 2);
});

test('a quiet In Progress card alerts once per quiet stretch, and activity resolves it', async () => {
  const { store, att, log, card, tick, iso } = setup({ staleHours: 24 });
  card('In Progress', [], iso());
  await att.sweep();
  assert.equal(log.length, 0);
  tick(25 * H);
  await att.sweep();
  await att.sweep();
  assert.deepEqual(log.map((l) => l.op), ['post']);
  assert.match(log[0].text, /No activity/);
  tick(H);
  card('In Progress', [], iso()); // something happened on the card in Linear
  await att.sweep();
  assert.equal(store.openAttentionFor('c1').length, 0);
  assert.match(log[1].text, /activity again/);
  tick(25 * H);
  await att.sweep();
  assert.equal(log.filter((l) => l.op === 'post').length, 2);
});

test('a linked session counts as activity, and "Claude is waiting" comes from its status', async () => {
  const { store, att, log, card, iso } = setup({ staleHours: 24 });
  card('In Progress', [], iso());
  store.insertSession({ id: 's1', cwd: 'C:/x', repo: null, branch: null, title: 's1', color: 1, status: 'working', transcript_path: null, permission_mode: null });
  store.setCardSession('c1', 's1', false);
  assert.deepEqual(att.reasonsFor(store.getCard('c1')!), []);
  store.updateSession('s1', { status: 'waiting' });
  assert.deepEqual(att.reasonsFor(store.getCard('c1')!).map((r) => r.reason), ['claude']);
  assert.equal(att.workingCardsFor('s1').length, 1);
  // The card itself has been quiet for 25 h, but its session was just active, so it isn't stale.
  card('In Progress', [], iso(Date.now() - 25 * H));
  store.updateSession('s1', { status: 'working' });
  await att.sweep();
  assert.equal(log.length, 0);
  // Detached, the same card is stale.
  store.setCardSession('c1', null, true);
  await att.sweep();
  assert.equal(log.length, 1);
});

test("a teammate's card: mentions of me alert, but its label and quiet spells don't", async () => {
  const { att, log, card, comment, change, labelEvent, tick, iso } = setup();
  const theirs = card('In Progress', ['needs-input'], iso(), 'u-pat');
  await change(theirs, { events: [labelEvent('label_added')] });
  assert.equal(log.length, 0);
  await change(theirs, { comments: [comment('u-pat', '@egranger can you check?')] });
  assert.equal(log.length, 1);
  tick(25 * H);
  card('In Progress', ['needs-input'], iso(Date.now() - 25 * H), 'u-pat');
  await att.sweep();
  assert.equal(log.filter((l) => /No activity/.test(l.text)).length, 0);
});
