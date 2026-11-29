# ZCode Accounts Hub

Tools that run several ZCode (Z.AI) accounts side by side in T3 Code, plus the
patches that make the `zcode-acp-server` bridge work well with T3 Code.

## Open the app

- **Desktop:** double-click **ZCode Accounts**.
- **Start menu:** type "ZCode Accounts".
- **Terminal:** `node hub\accounts-app.mjs`

A small window opens with three tabs:

| Tab | What it does |
|---|---|
| Accounts | A summary of the quota left per model across every account, then one compact row per account. Expand a row (click it) for the balances with refill/expiry, a usage chart, plan end dates, the T3 Code status and the Connect / Disconnect / Remove buttons. |
| Add account | Start a sign-in. The page opens in your browser by itself. If that browser is signed in to a different Z.AI account, use the incognito button next to it. Accounts with a plan connect to T3 Code on their own (a setting). |
| Connect to T3 Code | One card per account; manual setup values are collapsed under "Manual setup values". |

The window closes its background server about a minute after you close it.

## How it works

- Accounts are discovered, not registered: every folder under
  `~/.zcode-accounts` holding a signed-in `.zcode` tree, plus `~/.zcode`
  itself while it holds a sign-in. A fresh install starts with an empty list.
- The `~/.zcode` account is a regular account, no special status: it can be
  connected, disconnected and removed like any other. Removing it signs that
  account out (credentials only; the desktop app's tree and its other data
  stay), and it leaves the list until you sign in again.
- T3 Code runs one ZCode provider per account, pointed at it with
  `ZCODE_HOME=<that folder>`. Switching provider in a chat moves the chat to
  that account (T3 Code hands the conversation over).
- Subagents, skills, MCP servers and plugins are shared across accounts
  through folder links into `~/.zcode`. Removing an account never touches the
  originals.
- Usage history: `~/.zcode-accounts/usage-history.ndjson`.
- Nicknames: an account can be renamed in the app (`POST /api/label`); they
  live in `~/.zcode-accounts/labels.json` (written atomically) and are used as
  the T3 provider name when that account is connected (`ZCode · <nickname>`).

## Files

| Path | Purpose |
|---|---|
| `hub/accounts-app.mjs` + `.html` | The app (local server on 127.0.0.1:47321 + window) |
| `hub/static/app.css`, `hub/static/app.js` | The window's styles and UI logic, served at `/static/...` (the server injects the API token into the HTML) |
| `hub/balance-probe.mjs` | Reads one account's identity and plan balances |
| `hub/setup-account.mjs` | Prepares a new account folder (shared links, 1M context rules) |
| `hub/t3-connect.mjs` | Adds/removes a provider in T3 Code's `settings.json` |
| `hub/labels.mjs` | Account nicknames in `~/.zcode-accounts/labels.json` (atomic temp-file + rename writes) |
| `hub/static/forecast.js` | Burn-rate forecast math for one balance (shared by the app's front end and the tests) |
| `hub/tools/test-forecast.mjs` | Quick assertions for the forecast math (`node hub/tools/test-forecast.mjs`) |
| `hub/static/rank.js` | Which account to use next: the one-time grant that ends soonest first, then most tokens at risk, then most % left. Drives the "Use first" sort (the default) and the "Next up" tag; plain data in, so automatic account switching can reuse it |
| `hub/tools/test-rank.mjs` | Quick assertions for that order (`node hub/tools/test-rank.mjs`) |
| `hub/safe-remove.mjs` | Deletes an account folder without following links |
| `hub/screenshot.mjs` | Renders the app in demo mode and saves a PNG of every tab in dark and light (`node hub/screenshot.mjs <outDir> [--expand] [--login]`) |
| `hub/acp-smoke.mjs`, `hub/trace-proxy.mjs` | Test tools (one-prompt client, message recorder) |
| `hub/account-status.mjs`, `hub/raw-balance.mjs` | Diagnostics |
| `keyring-resolve.mjs` | Lets the ZCode CLI sign in outside the desktop app |
| `patch-zcode-acp-server.mjs` | Bridge patches: context meter, newest model table (all accounts), every active plan counted |
| `patch-t3-nightly.mjs`, `run-finalize.vbs` | T3 Code patch: ZCode subagents shown as subagents |
| `set-model-context-window.mjs` | Writes the 1M context window into the main account's config |

Re-run `node patch-zcode-acp-server.mjs` after updating `zcode-acp-server`,
and the T3 patch after a T3 Code update.
