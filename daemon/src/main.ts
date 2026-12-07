import { serve } from '@hono/node-server';
import { createCardAlerts, parseAlertStates } from './cardAlerts.ts';
import { createCardAttention } from './cardAttention.ts';
import { createCardLinker } from './cardLinks.ts';
import { config, slackEnabled } from './config.ts';
import { githubApi, githubCreds } from './github.ts';
import { makeStore, openDb } from './db.ts';
import { createLinearSync, linearGql } from './linear.ts';
import { createMerger } from './merge.ts';
import { createPrAlerts, fetchChecksFromGithub } from './prs.ts';
import { hookApp, publicApp } from './server.ts';
import * as slack from './slack.ts';
import { createWorkflow } from './workflow.ts';

const store = makeStore(openDb(config.dbPath));
const workflow = createWorkflow(store, {
  holdSeconds: config.approvalHoldSeconds,
  onBranchSeen: (sessionId, repo, branch) => {
    prAlerts.onBranchSeen(sessionId, repo, branch);
    void cards.onBranchSeen(sessionId, repo, branch).catch(cardFail);
  },
  onPrompt: (sessionId, prompt) => void cards.onPrompt(sessionId, prompt).catch(cardFail),
  workingCards: (sessionId) => attention.workingCardsFor(sessionId),
});
// Linear cards follow the Claude session working on them.
const cards = createCardLinker({ store, noteInSession: workflow.noteInSession });
const cardFail = (err: unknown) => console.error('[vcf] card link:', err instanceof Error ? err.message : err);
const prAlerts = createPrAlerts({
  store,
  postInSession: workflow.postInSession,
  post: slack.post,
  update: slack.update,
  fetchChecks: fetchChecksFromGithub,
  noCiWaitSeconds: config.noCiWaitSeconds,
  debounceMs: 5000,
  authors: config.githubAuthors,
  sessionForPr: (pr) => cards.sessionForPr(pr),
  onLinked: (pr) => void cards.onPrLinked(pr).catch(cardFail),
});

const cardAlerts = createCardAlerts({
  store,
  postInSession: workflow.postInSession,
  post: slack.post,
  update: slack.update,
  states: parseAlertStates(config.linearAlertStates),
  ownMoves: config.linearAlertOwnMoves,
});

const attention = createCardAttention({
  store,
  postInSession: workflow.postInSession,
  post: slack.post,
  update: slack.update,
  working: parseAlertStates(config.linearWorkingStates),
  needsInputLabel: config.linearNeedsInputLabel,
  staleHours: config.linearStaleHours,
});

const linearSync = config.linearApiKey
  ? createLinearSync({
      store,
      gql: linearGql(config.linearApiKey),
      teams: config.linearTeams,
      // Link first, so the alert goes in the card's workflow thread.
      onChange: (ch) =>
        void cards
          .onCardChange(ch.card, ch.quiet)
          .catch(cardFail)
          .then(() => cardAlerts.onCardChange(ch))
          .then(() => attention.onCardChange(ch)),
    })
  : null;

const merger = createMerger({
  store,
  gh: githubApi,
  fetchChecks: fetchChecksFromGithub,
  onMerged: (pr) => void prAlerts.evaluate(pr.repo, pr.number),
});

// Both listen on loopback only. cloudflared connects to the public port locally.
serve({ fetch: hookApp(workflow).fetch, port: config.hookPort, hostname: '127.0.0.1' }, (i) =>
  console.log(`[vcf] hooks   http://127.0.0.1:${i.port}/hooks (local only)`),
);
serve({ fetch: publicApp(store, workflow, {
    prAlerts,
    merger,
    cards,
    attention,
    linear: linearSync ? { sync: linearSync, webhookSecret: config.linearWebhookSecret } : undefined,
  }).fetch, port: config.publicPort, hostname: '127.0.0.1' }, (i) =>
  console.log(`[vcf] public  http://127.0.0.1:${i.port}  ->  ${config.publicBaseUrl}`),
);

console.log(`[vcf] db      ${config.dbPath}`);
console.log(`[vcf] slack   ${slackEnabled ? `posting to ${config.slackChannel}` : 'DRY RUN (set SLACK_BOT_TOKEN and SLACK_CHANNEL in .env)'}`);
console.log(`[vcf] approvals wait ${config.approvalHoldSeconds}s before falling back to Claude's own prompt`);

const gh = githubCreds();
if (!gh) {
  console.log(`[vcf] github  not set up (open ${config.publicBaseUrl}/github/setup)`);
} else {
  prAlerts.resumeAll();
  githubApi<{ slug: string }>('/app', { as: 'app' }).then(
    (a) => console.log(`[vcf] github  app ${a.slug} (ID ${gh.appId}), webhook at ${config.publicBaseUrl}/github/webhook`),
    (err) => console.error(`[vcf] github  app ${gh.appId} could not authenticate:`, err instanceof Error ? err.message : err),
  );
}

if (!linearSync) {
  console.log('[vcf] linear  not set up (set VCF_LINEAR_API_KEY in .env)');
} else {
  // With a webhook, polling is only a catch-up for missed deliveries; without one, it is the feed.
  const pollSeconds = config.linearWebhookSecret ? 600 : 60;
  const fail = (what: string) => (err: unknown) => console.error(`[vcf] linear  ${what} failed:`, err instanceof Error ? err.message : err);
  const start = (): Promise<void> =>
    linearSync
    .init()
    .then(async ({ viewer, teams }) => {
      console.log(
        `[vcf] linear  signed in as ${viewer.name}; watching ${teams.join(', ') || 'no teams'}; ` +
          (config.linearWebhookSecret ? `webhook at ${config.publicBaseUrl}/linear/webhook, catch-up poll every ${pollSeconds}s` : `polling every ${pollSeconds}s (no webhook secret)`),
      );
      await linearSync.backfill();
      await linearSync.poll();
      const linked = await cards.relinkEverything();
      if (linked) console.log(`[vcf] linear  attached ${linked} card(s) to the workflows working on them`);
      // "No activity" checks, and settling reasons that went away while we weren't looking.
      const sweep = () => void attention.sweep().catch(fail('attention sweep'));
      sweep();
      setInterval(sweep, 10 * 60_000);
      setInterval(() => void linearSync.poll().catch(fail('poll')), pollSeconds * 1000);
    })
    .catch((err) => {
      fail('start')(err);
      setTimeout(() => void start(), 60_000); // e.g. offline at boot; try again
    });
  void start();
}
