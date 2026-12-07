#!/usr/bin/env node
// Installs (or removes) the VCF hook relay in a Claude Code settings file.
//
//   node hooks/install.mjs --print              show the hooks block, change nothing
//   node hooks/install.mjs --project            this repo's .claude/settings.local.json (for testing)
//   node hooks/install.mjs --global             ~/.claude/settings.json (all your sessions)
//   node hooks/install.mjs --uninstall --global remove it again
//
// Writes a timestamped backup before changing a file, keeps every other setting and
// hook as is, and is safe to run twice (old VCF entries are replaced, not duplicated).

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = new Set(process.argv.slice(2));
const relay = fileURLToPath(new URL('./relay.mjs', import.meta.url)).replace(/\\/g, '/');
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const command = `node "${relay}"`;
const MARK = 'relay.mjs';

const events = {
  SessionStart: 10,
  SessionEnd: 5,
  UserPromptSubmit: 10,
  Stop: 10,
  Notification: 10,
  // Waits for your answer; the daemon's hold (max 540 s) stays under this.
  PermissionRequest: 600,
};

const block = Object.fromEntries(
  Object.entries(events).map(([e, timeout]) => [e, [{ hooks: [{ type: 'command', command, timeout }] }]]),
);

if (args.has('--print')) {
  console.log(JSON.stringify({ hooks: block }, null, 2));
  process.exit(0);
}

const target = args.has('--global')
  ? join(homedir(), '.claude', 'settings.json')
  : args.has('--project')
    ? join(repoRoot, '.claude', 'settings.local.json')
    : null;
if (!target) {
  console.error('Pass --print, --project or --global (optionally with --uninstall).');
  process.exit(1);
}

let settings = {};
if (existsSync(target)) {
  settings = JSON.parse(readFileSync(target, 'utf8'));
  const backup = `${target}.vcf-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(target, backup);
  console.log(`Backup: ${backup}`);
}

const isOurs = (group) => (group?.hooks ?? []).some((h) => typeof h.command === 'string' && h.command.includes(MARK));
const hooks = settings.hooks ?? {};

// Remove any earlier VCF entries.
for (const e of Object.keys(hooks)) {
  hooks[e] = (hooks[e] ?? []).filter((g) => !isOurs(g));
  if (hooks[e].length === 0) delete hooks[e];
}

if (!args.has('--uninstall')) {
  for (const [e, groups] of Object.entries(block)) hooks[e] = [...(hooks[e] ?? []), ...groups];
}

if (Object.keys(hooks).length) settings.hooks = hooks;
else delete settings.hooks;

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, JSON.stringify(settings, null, 2) + '\n');
console.log(`${args.has('--uninstall') ? 'Removed VCF hooks from' : 'Installed VCF hooks in'} ${target}`);
