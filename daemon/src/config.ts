import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

const envPath = join(repoRoot, '.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);

const env = process.env;
const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);

const dataDir = env.VCF_DATA_DIR || join(homedir(), '.vcf');
mkdirSync(dataDir, { recursive: true });

export const config = {
  publicPort: int(env.VCF_PUBLIC_PORT, 8787),
  hookPort: int(env.VCF_HOOK_PORT, 8788),
  publicBaseUrl: (env.VCF_PUBLIC_BASE_URL || 'http://localhost:8787').replace(/\/+$/, ''),
  slackBotToken: env.SLACK_BOT_TOKEN || '',
  slackSigningSecret: env.SLACK_SIGNING_SECRET || '',
  slackChannel: env.SLACK_CHANNEL || '',
  // Linear, with VCF_ names so a LINEAR_API_KEY meant for another tool isn't picked up.
  // A personal API key (Settings → Account → Security & Access; read-only is enough).
  linearApiKey: env.VCF_LINEAR_API_KEY || '',
  // Webhook signing secrets (Settings → Administration → API; needs a Linear admin), one per
  // webhook: `VCF:secret,M2C:secret,public:secret` (`public` = a webhook for "All public teams").
  // The older single VCF_LINEAR_WEBHOOK_SECRET still works. Teams no webhook covers are polled.
  linearWebhookSecrets: env.VCF_LINEAR_WEBHOOK_SECRETS || '',
  linearWebhookSecret: env.VCF_LINEAR_WEBHOOK_SECRET || '',
  // Team keys to watch until you pick them in the web app (Settings), comma-separated.
  // Blank = every team you're a member of.
  linearTeams: (env.VCF_LINEAR_TEAMS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Statuses that alert when a card moves into them, by name. Per team: `M2C:Ready for QA|Review`.
  linearAlertStates: env.VCF_LINEAR_ALERT_STATES || 'Ready,In Review',
  // "Needs my attention" (VCF-11): which statuses count as being worked on (same format as above),
  // the label that asks for my input, and how long without activity counts as stale.
  linearWorkingStates: env.VCF_LINEAR_WORKING_STATES || 'In Progress',
  linearNeedsInputLabel: env.VCF_LINEAR_NEEDS_INPUT_LABEL || 'needs-input',
  linearStaleHours: int(env.VCF_LINEAR_STALE_HOURS, 24),
  // Alert on moves you make yourself too.
  linearAlertOwnMoves: env.VCF_LINEAR_ALERT_OWN_MOVES === 'true',
  // Whose PRs alert (GitHub logins, comma-separated). PRs on a Claude session's branch always do.
  // Blank = every PR the app can see.
  githubAuthors: (env.VCF_GITHUB_AUTHORS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  // A PR whose commit has no checks at all after this long counts as "CI passed".
  noCiWaitSeconds: int(env.VCF_NO_CI_WAIT_SECONDS, 180),
  // Hooks are installed with a 600 s timeout; keep the hold well under it.
  approvalHoldSeconds: Math.min(int(env.VCF_APPROVAL_HOLD_SECONDS, 120), 540),
  dataDir,
  dbPath: join(dataDir, 'vcf.db'),
  // GitHub App. Leave blank to use the files the /github/setup flow saves in the data dir.
  githubAppId: env.GITHUB_APP_ID || '',
  githubPrivateKeyPath: env.GITHUB_APP_PRIVATE_KEY_PATH || '',
  githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET || '',
  webDist: join(repoRoot, 'web', 'dist'),
};

export const slackEnabled = Boolean(config.slackBotToken && config.slackChannel);
