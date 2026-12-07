#!/usr/bin/env node
// Claude Code hook relay: forwards the hook's stdin JSON to the local VCF daemon.
//
// Fail-open by design: if the daemon is down or anything goes wrong, this exits 0
// with no output, so Claude Code behaves exactly as if the hook weren't installed.
// Only PermissionRequest waits for an answer; every other event returns at once.

const port = process.env.VCF_HOOK_PORT || '8788';

let input = '';
for await (const chunk of process.stdin) input += chunk;

let event = '';
try {
  event = JSON.parse(input).hook_event_name ?? '';
} catch {
  process.exit(0);
}

const waits = event === 'PermissionRequest';

try {
  const res = await fetch(`http://127.0.0.1:${port}/hooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: input,
    // The daemon decides how long to hold; Claude's hook timeout is the outer limit.
    signal: AbortSignal.timeout(waits ? 590_000 : 3_000),
  });
  if (waits && res.ok) {
    const out = (await res.text()).trim();
    if (out && out !== '{}') process.stdout.write(out);
  }
} catch {
  // Daemon not running or timed out: no decision, normal behavior.
}
process.exit(0);
