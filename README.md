# Vibe Code Flow

One place on your phone to see and resolve everything waiting on you across Claude Code
sessions, GitHub PRs and Linear cards. It runs on your desktop next to your Claude Code
sessions. Alerts arrive in Slack, color-coded by workflow, and links open in Chrome.

```
Phone: Slack alerts ──tap──► Chrome ──► Cloudflare Tunnel + Access
                                               │
Desktop ───────────────────────────────────────▼
  daemon (Node + Hono + SQLite)
   ├─ :8787 public  web app, /api, /go, /slack/actions      ← tunnel points here
   ├─ :8788 local   /hooks                                  ← Claude Code hooks (never tunneled)
   └─ posts to Slack: one thread per workflow, buttons for approvals
```

## What works today (Phase 0–2)

- **Every Claude Code session on this machine** reports to the daemon through global hooks,
  `/remote-control` sessions included. A **workflow** is one Claude session. It gets a color
  (🔵 🟠 🟢 🟣 🔴 🟡 🟤 ⚫), a title, and its repo and branch.
- **Permission requests**: a Slack message with **Allow** and **Deny**. The hook waits up to
  `VCF_APPROVAL_HOLD_SECONDS` (default 120) for your answer from Slack or the web app. With no
  answer, Claude shows its normal prompt (terminal or Claude app) and the Slack message says so.
- **Turn done**: a Slack message with Claude's last reply. It collapses to "✓ you replied" once
  you send the next prompt, so the channel shows only what's still open.
- **Needs input** (questions and dialogs): an alert with a link.
- **Web app**: a "Waiting on you" list, workflow pages with an activity log, and approval pages.
- **Fail-open**: if the daemon is down, the hook exits silently and Claude behaves normally.

Not built yet: GitHub (PRs, CI-passed alerts, merge), Linear (status alerts, "needs attention"
rules), chatting from the web app, linking PRs and cards to workflows. See the Linear team
**Vibe Code Flow (VCF)**.

## Setup

Needs Node 24+ (built-in SQLite and TypeScript), Git, Claude Code, and `cloudflared`.

### 1. Run the daemon

```powershell
npm install
copy .env.example .env      # fill in later steps; works in Slack dry-run mode without them
npm start                   # builds the web app, then starts the daemon
```

### 2. Install the hooks

```powershell
npm run hooks:print     # see exactly what gets added
npm run hooks:global    # add to ~/.claude/settings.json (backup written first)
npm run hooks:uninstall # remove again
```

Hooks run `node hooks/relay.mjs` for SessionStart, SessionEnd, UserPromptSubmit, Stop,
Notification and PermissionRequest. Other settings and hooks are left alone.
`npm run hooks:project` installs them for this repo only, for testing.

### 3. Cloudflare Tunnel and Access

1. `winget install Cloudflare.cloudflared`, then `cloudflared tunnel login`.
2. `cloudflared tunnel create vcf` and route a hostname to it, for example
   `cloudflared tunnel route dns vcf vcf.<your-domain>`.
3. Point the tunnel at **`http://127.0.0.1:8787`** (use `127.0.0.1`, not `localhost`: on Windows
   `localhost` tries IPv6 first and the daemon listens on IPv4 only).
4. In Cloudflare Zero Trust, add an **Access application** for the hostname that allows only
   your email. Add two **Bypass** policies, which need no login:
   - `/slack/actions`: Slack can't log in. Requests are verified with Slack's signing secret.
   - `/go`: Slack's in-app browser isn't logged in. It only redirects to a page on this site.
5. Set `VCF_PUBLIC_BASE_URL=https://vcf.<your-domain>` in `.env`.
6. Run cloudflared as a Windows service (`cloudflared service install`) so it starts with Windows.

Never point the tunnel at port 8788. That port is for local hooks only.

### 4. Slack app

1. https://api.slack.com/apps → **Create New App** → **From a manifest**. Paste
   `slack/manifest.json` with your tunnel host filled in.
2. Install it to the workspace. A work workspace may need admin approval.
3. Copy the **Bot User OAuth Token** to `SLACK_BOT_TOKEN`, and the **Signing Secret** (Basic
   Information) to `SLACK_SIGNING_SECRET`.
4. `SLACK_CHANNEL`: your own member ID (`U…`, from Profile → ⋯ → Copy member ID) gets alerts as
   DMs from the app, which notify by default. A channel ID (`C…`) works too. Invite the app to
   the channel and set the channel's notifications to "All new messages".
5. Restart the daemon. Its startup log says `posting to …` instead of `DRY RUN`.

### 5. Open links in Chrome, not Slack's browser

Every Slack link goes through `/go`, which hands the page to Chrome:

- **iPhone**: uses Chrome's `googlechromes://` link scheme. Simplest option: in Slack, turn off
  **Preferences → Advanced → Open web pages in app**, and make Chrome the default browser
  (iOS Settings → Chrome → Default Browser App). Then `/go` just redirects.
- **Android**: Slack opens Chrome Custom Tabs, which already share Chrome's login. For WebViews,
  `/go` uses an `intent://` link aimed at Chrome.

### 6. Start with Windows

Task Scheduler → Create Task → trigger **At log on** → action `npm` with arguments `start`,
starting in this folder. Or use `pm2` / `nssm` if you prefer.

## Development

```powershell
npm run dev        # daemon with --watch (dry-run Slack if no token)
npm run dev:web    # Vite on :5173, proxies /api to the daemon
npm test           # unit tests (node:test)
npm run typecheck
```

Data lives in `~/.vcf/vcf.db` (`VCF_DATA_DIR` to change).
