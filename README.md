# Vibe Code Flow

One place on your phone to see and resolve everything waiting on you across Claude Code
sessions, GitHub PRs and Linear cards. It runs on your desktop next to your Claude Code
sessions. Alerts arrive in Slack, color-coded by workflow, and links open in Chrome.

```
Phone: Slack alerts ──tap──► Chrome ──► Cloudflare Tunnel + Access
                                               │
Desktop ───────────────────────────────────────▼
  daemon (Node + Hono + SQLite)
   ├─ :8787 public  web app, /api, /go, /slack/actions,     ← tunnel points here
   │                /github/webhook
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
- **Web app**: a "Waiting on you" list (approvals, waiting sessions, cards that need you), open PRs
  ("CI passed" first, grouped by workflow), your Linear cards by status (furthest along first,
  grouped by workflow color; teammates' cards folded away), workflow pages with their PRs, cards
  and an activity log, and approval pages.
- **Card page** (`/cards/<ID>`): status, team, assignee, priority, labels, the description,
  linked PRs (they name the card, or use its Linear branch), comments and history, with a big
  **Open in Linear** button for anything the app can't do (status, assigning, commenting). It
  re-reads the card from Linear if our copy is more than 30 s old. Slack card alerts open here.
- **PR page** (`/prs/<owner>/<repo>/<number>`): description, checks with links to their logs,
  reviews and comments, and every changed file with its diff. Line comments sit on their file.
  Diffs wrap by default (turn off **Wrap lines** to scroll sideways), and files over 300 lines
  start collapsed. Slack's **Open PR** button opens this page in Chrome; **GitHub** opens GitHub.
- **Merge** from the "PR ready" Slack alert or the PR page, after a confirmation. It merges only
  the commit you saw pass CI: a newer push, failing or running CI, a draft or conflicts stop it.
  It uses squash when the repo allows it, else a merge commit, else rebase, then deletes the
  branch (unless the repo already auto-deletes branches, or the branch is in a fork). When GitHub
  refuses (required reviews, branch protection), you see GitHub's reason in Slack or on the page,
  and nothing is merged. The merge is made by the GitHub App, so GitHub shows it as the app's bot.
- **Fail-open**: if the daemon is down, the hook exits silently and Claude behaves normally.

- **PR ready**: one GitHub App sends PR and CI events for your repos. When an open, non-draft PR's
  latest commit has passed every check run and commit status, you get one Slack alert. It goes in
  the thread of the Claude session on that branch, in its color, or on its own (🔀) if there is
  none. Nothing is sent while CI runs.
  - A new push edits that message to "⏳ CI running" and alerts again once CI passes.
  - Failing CI edits it to ❌ with the failing checks. A PR that fails before it ever passed
    stays quiet.
  - Merging or closing edits it to "Merged" / "Closed".
  - **Which workflow:** a PR belongs to the Claude session that most recently worked on its branch.
    The daemon keeps each session's branch history, so a session that has since switched branches
    still gets its PR. Worktrees work too. If the PR arrives before the session reports the branch,
    it is linked as soon as the session does. A PR from the default branch isn't linked.
  - **Move or detach** a PR with the Workflow picker on its card (home page or workflow page).
    A PR you set by hand is never re-linked automatically.
  - Only your PRs: set `VCF_GITHUB_AUTHORS` to your GitHub login. PRs on a Claude session's
    branch always alert.
  - A commit with no checks at all counts as passed after `VCF_NO_CI_WAIT_SECONDS` (default 180).
  - A PR with no session on its branch takes the workflow of a Linear card it names (in its title
    or branch).
- **Linear cards follow their workflow.** A card belongs to the Claude session working on it. The
  strongest sign wins, then the most recent session:
  1. The session worked on the card's Linear branch (`egranger/vcf-9-…`).
  2. A branch the session worked on names the card (`fix/vcf-9`).
  3. One of your prompts in the session names it ("start on VCF-9").
  4. A PR of that session names it in its title or branch.

  The card shows on the workflow page in its color, and a quiet note (no notification) goes in
  the workflow's Slack thread. A card with no match shows in gray. Move or detach a card with the
  Workflow picker, like a PR; a card you set by hand is never re-linked.
- **Only your cards alert.** Status, label and no-activity alerts are for cards assigned to you or
  linked to one of your workflows. A comment that @mentions you alerts whoever's card it is.
- **Card moved to Ready or In Review**: one Slack alert, in the card's workflow thread and color,
  or on its own (📋) if it has none. It shows the move, the assignee and who moved it, with
  **Open** (the card in the web app) and **Linear** buttons.
  - When the card moves on (say to Done), the alert is edited to show that. Moving into an
    alerting status again sends a new alert.
  - Moves you make yourself don't alert, unless `VCF_LINEAR_ALERT_OWN_MOVES=true`.
  - Which statuses alert: `VCF_LINEAR_ALERT_STATES` (default `Ready,In Review`), matched by name.
    Teams that name them differently get their own list: `Ready,In Review,M2C:Ready for QA|Review`.
  - A card created straight into one of those statuses alerts too. Moves more than 2 hours old
    (caught up after the daemon was off) don't.

- **In Progress card needs you**: an alert in the card's workflow thread (or on its own) that
  names the reason, once per occurrence:
  - 💬 a comment mentions you (`@your-handle`, your profile link). Your own comments don't count.
    Resolved when you reply on the card.
  - 🙋 the `needs-input` label is added (`VCF_LINEAR_NEEDS_INPUT_LABEL`). Resolved when it comes off.
  - 💤 nothing happened for 24 hours (`VCF_LINEAR_STALE_HOURS`): no change, comment, or activity
    in its workflow or that workflow's PRs. Resolved by any activity; alerts again after the next
    quiet stretch.
  - ⏳ the Claude session working on it is waiting on you. That session already alerts ("Turn done",
    approvals), so there's no extra message: those messages name the card instead.

  Moving the card out of In Progress resolves everything, and resolved alerts are edited to say
  why. Cards that need you show under **Waiting on you** in the web app. Which statuses count as
  being worked on: `VCF_LINEAR_WORKING_STATES` (default `In Progress`, per-team like above).

Not built yet: leaving review comments, changing cards from the app, chatting from the web app. See the Linear team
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
   your email. Add **Bypass** policies for these paths, which need no login:
   - `/slack/actions`: Slack can't log in. Requests are verified with Slack's signing secret.
   - `/github/webhook`: GitHub can't log in. Requests are verified with the app's webhook secret.
   - `/linear/webhook`: Linear can't log in. Requests are verified with the webhook's signing secret.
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

### 5. GitHub App

One app, installed on your account, covers every repo.

1. Add `github/webhook` to the Access **Bypass** application (step 3).
2. Open `https://vcf.<your-domain>/github/setup`. If your repos belong to an organization, type
   its name (you must be an org owner or GitHub App manager), so the org owns the app. A private
   app can only be installed on the account that owns it. Press **Create on GitHub**. GitHub
   shows the app with its settings filled in. Change the name if it's taken, then create it.
3. GitHub sends you back to the daemon, which saves the app's private key and webhook secret in
   `~/.vcf/` (`github-app.pem`, `github-app.json`). Nothing goes in `.env` or the repo.
4. Follow the **install** link, pick the organization, and choose **All repositories**.
5. No restart needed. From the next start, the daemon's log shows `github  app <name>`.

The app asks for: Pull requests (read/write), Contents (read/write, for merging), Checks (read),
Commit statuses (read), Metadata (read). Events: Pull request, Pull request review, Check run,
Check suite, Status. To create the app by hand instead, set `GITHUB_APP_ID`,
`GITHUB_APP_PRIVATE_KEY_PATH` and `GITHUB_WEBHOOK_SECRET` in `.env`, with the webhook URL
`https://vcf.<your-domain>/github/webhook`.

GitHub's app page → **Advanced** shows recent deliveries and can redeliver them. The daemon drops
deliveries it has already seen.

### 6. Linear

The daemon keeps a copy of the open cards in your Linear teams: status, history, labels and
comments. Later features (status alerts, "needs attention", cards in the web app) build on it.

1. **API key** (needed): Linear → Settings → Account → Security & Access → new personal API key.
   **Read** access is enough, and you can limit it to the teams you want. Put it in `.env` as
   `VCF_LINEAR_API_KEY`. Don't paste it anywhere else.
2. **Teams**: pick them in the web app under **Settings** (link at the bottom of the home page).
   It lists every team the API key can see, and whether each is private and has a webhook.
   Unticking a team drops its cards. `VCF_LINEAR_TEAMS=VCF,M2C` sets the starting choice only;
   blank means every team you're in. A team missing from the list means the key can't see it.
3. **Webhooks** (optional, needs a Linear admin): Settings → Administration → API → new webhook,
   URL `https://vcf.<your-domain>/linear/webhook`, with **Issues** and **Comments** turned on, and
   add `linear/webhook` to the Access **Bypass** application (step 3).
   - A webhook set to "All public teams" gets nothing from a **private** team, so each private team
     needs its own webhook. You can't change a webhook's team after creating it.
   - Put the signing secrets in `.env`, labeled by what each webhook covers:
     `VCF_LINEAR_WEBHOOK_SECRETS=VCF:<secret>,M2C:<secret>,public:<secret>`. A team-labeled secret
     only accepts that team's cards. The old single `VCF_LINEAR_WEBHOOK_SECRET` still works.
4. Restart the daemon. Its log says `linear  signed in as …; watching …`, then which teams
   have a webhook and which are polled.

A team without a webhook is polled every 60 seconds instead. It's the same data, just up to a
minute late. With a webhook, changes arrive within seconds and a poll every 10 minutes catches
anything missed. On first start it copies every open card, without alerting.

### 7. Open links in Chrome, not Slack's browser

Every Slack link goes through `/go`, which hands the page to Chrome:

- **iPhone**: uses Chrome's `googlechromes://` link scheme. Simplest option: in Slack, turn off
  **Preferences → Advanced → Open web pages in app**, and make Chrome the default browser
  (iOS Settings → Chrome → Default Browser App). Then `/go` just redirects.
- **Android**: Slack opens Chrome Custom Tabs, which already share Chrome's login. For WebViews,
  `/go` uses an `intent://` link aimed at Chrome.

### 8. Start with Windows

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
