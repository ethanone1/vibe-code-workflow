import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.VCF_DATA_DIR = mkdtempSync(join(tmpdir(), 'vcf-cards-'));

const { makeStore, openDb } = await import('./db.ts');
const { createCardLinker, identifiersIn, names } = await import('./cardLinks.ts');

function setup() {
  const store = makeStore(openDb(':memory:'));
  const notes: { session: string; text: string }[] = [];
  let n = 0;
  const linker = createCardLinker({
    store,
    noteInSession: async (s, msg) => {
      notes.push({ session: s.id, text: msg.text });
      return `ts${++n}`;
    },
  });
  const session = (id: string, status: 'working' | 'ended' = 'working') =>
    store.insertSession({ id, cwd: `C:/code/${id}`, repo: 'Org/repo', branch: 'main', title: id, color: 0, status, transcript_path: null, permission_mode: null });
  const card = (identifier: string, extra: Partial<{ branch_name: string | null; state_type: string }> = {}) => {
    const id = `card-${identifier}`;
    store.upsertCard({
      id, identifier, team_id: 't1', team_key: identifier.split('-')[0], title: `Title of ${identifier}`, description: null,
      url: `https://linear.app/x/issue/${identifier}`, state_id: 's1', state_name: 'Ready', state_type: extra.state_type ?? 'unstarted',
      assignee_id: null, assignee_name: null, labels: '[]', branch_name: extra.branch_name ?? null, priority: 0,
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    });
    return store.getCard(id)!;
  };
  const prompt = (sessionId: string, text: string) => store.addEvent(sessionId, 'UserPromptSubmit', text);
  const sleep = (ms = 5) => new Promise((r) => setTimeout(r, ms)); // so timestamps differ
  return { store, linker, notes, session, card, prompt, sleep };
}

test('identifiersIn finds card ids, upper-cased, once each', () => {
  assert.deepEqual(identifiersIn('start on vcf-9, then VCF-9 and M2C-12'), ['VCF-9', 'M2C-12']);
  assert.deepEqual(identifiersIn('egranger/vcf-12-linear-cards'), ['VCF-12']);
  assert.deepEqual(identifiersIn(null), []);
});

test('names() respects word boundaries', () => {
  assert.ok(names('start on VCF-9', 'VCF-9'));
  assert.ok(names('egranger/vcf-9-attach', 'VCF-9'));
  assert.ok(!names('start on VCF-90', 'VCF-9'));
  assert.ok(!names('XVCF-9', 'VCF-9'));
});

test('a prompt naming a card attaches it, logs it and notes it in the thread', async () => {
  const { store, linker, notes, session, card, prompt } = setup();
  session('s1');
  const c = card('VCF-9');
  prompt('s1', 'start on VCF-9');
  await linker.onPrompt('s1', 'start on VCF-9');
  assert.equal(store.getCard(c.id)!.session_id, 's1');
  assert.equal(store.getCard(c.id)!.slack_ts, 'ts1');
  assert.equal(notes.length, 1);
  assert.match(store.recentEvents('s1')[0].summary!, /VCF-9 linked \(prompt\)/);
  // Saying it again changes nothing and posts nothing.
  await linker.onPrompt('s1', 'VCF-9 again');
  assert.equal(notes.length, 1);
});

test('VCF-90 in a prompt does not attach VCF-9', async () => {
  const { store, linker, session, card, prompt } = setup();
  session('s1');
  const c = card('VCF-9');
  card('VCF-90');
  prompt('s1', 'look at VCF-90');
  await linker.onPrompt('s1', 'look at VCF-90');
  assert.equal(store.getCard(c.id)!.session_id, null);
  assert.equal(store.getCardByIdentifier('VCF-90')!.session_id, 's1');
});

test("the card's Linear branch beats a newer prompt mention", async () => {
  const { store, linker, session, card, prompt, sleep } = setup();
  session('builder');
  session('chatter');
  const c = card('VCF-9', { branch_name: 'egranger/vcf-9-attach' });
  store.recordBranch('builder', 'Org/repo', 'egranger/vcf-9-attach');
  await linker.onBranchSeen('builder', 'Org/repo', 'egranger/vcf-9-attach');
  assert.equal(store.getCard(c.id)!.session_id, 'builder');
  await sleep();
  prompt('chatter', 'what was VCF-9 about?');
  await linker.onPrompt('chatter', 'what was VCF-9 about?');
  assert.equal(store.getCard(c.id)!.session_id, 'builder');
  assert.equal(linker.bestSession(c)?.reason, 'linear branch');
});

test('the identifier in another branch name counts, and the most recent prompt wins among prompts', async () => {
  const { store, linker, session, card, prompt, sleep } = setup();
  session('a');
  session('b');
  const c = card('VCF-3');
  prompt('a', 'start on VCF-3');
  await linker.onPrompt('a', 'start on VCF-3');
  assert.equal(store.getCard(c.id)!.session_id, 'a');
  await sleep();
  prompt('b', 'continue VCF-3');
  await linker.onPrompt('b', 'continue VCF-3');
  assert.equal(store.getCard(c.id)!.session_id, 'b');
  store.recordBranch('a', 'Org/repo', 'fix/vcf-3-thing');
  await linker.onBranchSeen('a', 'Org/repo', 'fix/vcf-3-thing');
  assert.equal(store.getCard(c.id)!.session_id, 'a');
  assert.equal(linker.bestSession(c)?.reason, 'branch name');
});

test('a card you placed by hand stays put, and detaching posts nothing', async () => {
  const { store, linker, notes, session, card, prompt } = setup();
  session('s1');
  session('s2');
  const c = card('VCF-4');
  await linker.setByHand(c, 's2');
  assert.equal(store.getCard(c.id)!.session_id, 's2');
  assert.equal(store.getCard(c.id)!.link_manual, 1);
  assert.equal(notes.length, 1);
  prompt('s1', 'start on VCF-4');
  await linker.onPrompt('s1', 'start on VCF-4');
  assert.equal(store.getCard(c.id)!.session_id, 's2');
  await linker.setByHand(store.getCard(c.id)!, null);
  assert.equal(store.getCard(c.id)!.session_id, null);
  await linker.onPrompt('s1', 'start on VCF-4');
  assert.equal(store.getCard(c.id)!.session_id, null);
  assert.equal(notes.length, 1);
});

test('a PR with a workflow carries the cards it names, and a PR without one takes the card workflow', async () => {
  const { store, linker, session, card } = setup();
  session('s1');
  const c = card('VCF-5');
  const pr = {
    repo: 'Org/repo', number: 3, title: 'VCF-5: merge from Slack', head_ref: 'feature', head_sha: 'abc', base_ref: 'main',
    author: 'me', state: 'open' as const, draft: 0, merged: 0, url: 'u', installation_id: 1, additions: 1, deletions: 1, changed_files: 1,
  };
  store.upsertPr(pr);
  store.updatePr('Org/repo', 3, { session_id: 's1' });
  await linker.onPrLinked(pr);
  assert.equal(store.getCard(c.id)!.session_id, 's1');
  assert.equal(linker.bestSession(c)?.reason, 'pull request');
  assert.equal(linker.sessionForPr({ title: 'Follow-up for vcf-5', head_ref: 'other' })?.id, 's1');
  assert.equal(linker.sessionForPr({ title: 'Unrelated', head_ref: 'other' }), undefined);
});

test('quiet links, ended sessions and done cards get no Slack note, but still log', async () => {
  const { store, linker, notes, session, card, prompt } = setup();
  session('live');
  session('old', 'ended');
  const quiet = card('VCF-6');
  prompt('live', 'VCF-6');
  await linker.onCardChange(quiet, true);
  const ended = card('VCF-7');
  prompt('old', 'VCF-7');
  await linker.onCardChange(ended, false);
  const done = card('VCF-8', { state_type: 'completed' });
  prompt('live', 'VCF-8');
  await linker.onCardChange(done, false);
  assert.equal(notes.length, 0);
  assert.deepEqual(
    [quiet, ended, done].map((c) => store.getCard(c.id)!.session_id),
    ['live', 'old', 'live'],
  );
  assert.ok(store.recentEvents('old').some((e) => e.event === 'LinearCard'));
});

test('relinkEverything attaches stored cards and counts them', async () => {
  const { linker, session, card, prompt } = setup();
  session('s1');
  card('VCF-10');
  card('VCF-11');
  prompt('s1', 'start on VCF-10 and VCF-11');
  assert.equal(await linker.relinkEverything(), 2);
  assert.equal(await linker.relinkEverything(), 0);
});
