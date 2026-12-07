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
  // Hooks are installed with a 600 s timeout; keep the hold well under it.
  approvalHoldSeconds: Math.min(int(env.VCF_APPROVAL_HOLD_SECONDS, 120), 540),
  dbPath: join(dataDir, 'vcf.db'),
  webDist: join(repoRoot, 'web', 'dist'),
};

export const slackEnabled = Boolean(config.slackBotToken && config.slackChannel);
