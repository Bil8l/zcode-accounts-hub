# ZCode Accounts Hub

[![CI](https://github.com/Bil8l/zcode-accounts-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/Bil8l/zcode-accounts-hub/actions/workflows/ci.yml)

Tools that run several ZCode (Z.AI) accounts side by side in T3 Code, plus the
patches that make the `zcode-acp-server` bridge work well with T3 Code.
Runs on Windows and macOS.

## Install

Newest releases offer ready installers for both systems:

- **Windows:** download `ZCode-Accounts-Setup-<ver>.exe`, double-click it. No
  Node is needed to run the installer. If SmartScreen asks: More info, Run
  anyway.
- **macOS:** download the zip for your Mac's chip
  (`ZCode-Accounts-<ver>-macOS-arm64.zip` on Apple Silicon,
  `ZCode-Accounts-<ver>-macOS-x64.zip` on Intel), double-click it in Finder
  and drag **ZCode Accounts** into Applications. The app carries its own
  Node.js, so nothing else is needed on the Mac. The first time you open it:
  right-click, Open (the app is not code-signed).

Updates happen inside the app (one click in its window), so this is a
one-time install: newer releases arrive through the app's own updater, which
swaps the app files and keeps accounts, balances and settings in
`~/.zcode-accounts`.

Prefer setting it up by hand from a checkout? The steps are under
"Open the app" below.

## Open the app

**Windows**

- **Desktop:** double-click **ZCode Accounts**.
- **Start menu:** type "ZCode Accounts".
- **Terminal:** `node hub\accounts-app.mjs`

**macOS**

- **Installed app:** open **ZCode Accounts** from Applications. It carries
  its own Node.js, so the Mac needs nothing else for the app itself.
- **From a checkout:** needs Node.js (nodejs.org), the ZCode desktop app, and
  `npm install -g zcode-acp-server`. Then double-click
  **ZCode Accounts.command** in the `hub` folder, or run
  `node hub/accounts-app.mjs` in a terminal.

The first run may ask macOS to confirm opening a file that came from the
internet (right-click, Open). Two settings read differently on macOS:

- "Keep running" keeps the server checking quotas after the window closes
  (there is no tray icon on macOS); opening the .command again brings the
  window back.
- "Start at login" installs a LaunchAgent
  (`~/Library/LaunchAgents/com.zcode.accounts-hub.plist`) that starts the app
  in the background at sign-in; turning it off removes the plist.

Everything else (accounts, sign-in, T3 Code providers, the ZCode · Auto
switcher) works the same on both platforms. Account folders on macOS share
subagents and skills with `~/.zcode` through symlinks instead of Windows
junctions.

A small window opens with three tabs:

| Tab | What it does |
|---|---|
| Accounts | A summary of the quota left per model across every account, then one compact row per account. Expand a row (click it) for the balances with refill/expiry, a usage chart, plan end dates, the T3 Code status and the Connect / Disconnect / Remove buttons. |
| Add account | Start a sign-in. The page opens in your browser by itself. If that browser is signed in to a different Z.AI account, use the incognito button next to it. Accounts with a plan connect to T3 Code on their own (a setting). |
| Connect to T3 Code | The "ZCode · Auto" card (Connect / Disconnect, recent switches), then one card per account; manual setup values are collapsed under "Setup values". |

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
- "ZCode · Auto" is one more T3 provider that picks the account per chat.
  T3 Code starts `hub/auto-bridge.mjs` for each chat. It picks the account
  the window marks "Next up" (skipping any marked used up), starts the real
  bridge on it, and passes everything through. When the gateway says the
  account's quota is used up, it marks it in
  `~/.zcode-accounts/used-up.json` until the reset, replaces the error with
  "<name>'s quota is used up. Send your message again to continue on
  <next>", and stops; T3 Code restarts the connection on the next message.
  Picks and switches are logged in `~/.zcode-accounts/auto-switch.log`.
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
| `hub/accounts.mjs` | Finds the signed-in accounts and probes their balances (shared by the app and the switcher) |
| `hub/paths.mjs` | Where the bridge, the ZCode CLI and the node command T3 Code starts live on this platform (Windows or macOS) |
| `hub/auto-bridge.mjs` | The "ZCode · Auto" switcher T3 Code runs per chat |
| `hub/auto-pick.mjs`, `hub/used-up.mjs`, `hub/quota-error.mjs` | Its parts: which account, which are used up and until when, whether an error is a quota stop (the bridge's own classifier) |
| `hub/tools/test-auto-pick.mjs`, `hub/tools/test-auto-bridge.mjs` | Their tests (the second runs the switcher end to end with a stand-in bridge) |
| `hub/setup-account.mjs` | Prepares a new account folder (shared links, 1M context rules) |
| `hub/t3-connect.mjs` | Adds/removes a provider in T3 Code's `settings.json` |
| `hub/ZCode Accounts.command` | macOS launcher: starts the app in the background and opens its window |
| `hub/labels.mjs` | Account nicknames in `~/.zcode-accounts/labels.json` (atomic temp-file + rename writes) |
| `hub/static/forecast.js` | Burn-rate forecast math for one balance (shared by the app's front end and the tests) |
| `hub/tools/test-forecast.mjs` | Quick assertions for the forecast math (`node hub/tools/test-forecast.mjs`) |
| `hub/static/rank.js` | Which account to use next: the one-time grant that ends soonest first, then most tokens at risk, then most % left. Drives the "Use first" sort (the default) and the "Next up" tag; plain data in, so automatic account switching can reuse it |
| `hub/tools/test-rank.mjs` | Quick assertions for that order (`node hub/tools/test-rank.mjs`) |
| `hub/tools/test-updater-bundle.mjs` | The updater against the macOS bundle layout, headless on every platform: the swap replaces only the app tree while the launcher and the embedded Node runtime stay byte for byte, the next launch runs the new version, a failed swap rolls back |
| `hub/tools/test-macos-bundle.mjs` | The full bundle smoke test (gated, `ZCA_MACOS_BUNDLE_FULL=1`): builds the bundles, extracts one, launches the embedded node, checks the launcher's node resolution and runs the updater against a copy of the real bundle. CI runs it on macos-latest | |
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

## Development & releases

The repo runs CI on every PR: the three-platform suite (Windows, macOS and
Linux runners, Node 20: syntax-check of every tracked `.mjs`, then every
`hub/tools/test-*.mjs`) plus a macos-latest job that builds the macOS
bundles, extracts one, launches the embedded Node binary and runs the
updater checks against the bundle. Releases are built locally, no release
jobs involved. One command builds and verifies everything into `dist/`:

    node hub/tools/build-installers.mjs

Add `--release` (the GitHub CLI must be signed in, `gh auth login`) to also
publish every artifact on the GitHub Release `v<semver>` with auto-generated
notes, or `--out <dir>` to build somewhere else. It builds:

- `zcode-accounts-<semver>.zip`: the app tree from the committed state
  (`git archive HEAD`), the asset the in-app auto-update installs.
- `SHA256SUMS.txt`: a checksum line for every other artifact.
- `ZCode-Accounts-Setup-<semver>.exe`: the Windows setup, a Node single
  executable (Node >= 20.12, built on Windows): double-click it and it
  installs the app per-user (no admin, `%LOCALAPPDATA%\Programs\
  ZCodeAccounts`), adds the Desktop and Start menu shortcuts and starts the
  app. No Node is needed to run the installer. For scripts and tests it
  takes `--dir <path>`, `--no-shortcuts`, `--no-launch`, `--no-bridge`;
  `--version` prints the setup version.
- `ZCode-Accounts-<semver>-macOS-arm64.zip` and
  `ZCode-Accounts-<semver>-macOS-x64.zip`: the `ZCode Accounts.app` bundle
  per Mac architecture (Info.plist, an executable launcher, the embedded
  Node.js runtime under `Contents/Resources/runtime`, the app tree under
  `Contents/Resources/app`), packed as a Finder-native zip: double-click it,
  drag the app to Applications. The zip is written by hand so the Unix modes
  ride in every entry no matter which host builds it; Finder restores them
  on extraction, executable bits included. The embedded Node runtime (the
  official nodejs.org darwin tarballs, verified against their published
  `SHASUMS256.txt` before use) means no Node.js is needed on the Mac; the
  launcher inside the bundle prefers it and only falls back to a system
  Node.js, with a clear message, if it is missing. Updates still happen
  inside the app: the updater swaps the app tree and leaves the launcher and
  the runtime alone (`hub/tools/test-updater-bundle.mjs` verifies this on
  every platform; `hub/tools/test-macos-bundle.mjs` does the same against a
  real extracted bundle in CI and wherever `ZCA_MACOS_BUNDLE_FULL=1`).

Every artifact is verified before the script reports success (zip contents
and VERSION, bundle structure and modes, the setup exe answering
`--version`, checksums recomputed). The fast logic of the script runs in CI
on all three platforms (`hub/tools/test-build-installers.mjs`); the slow
full build, the runtime downloads and the scripted install are exercised
with `ZCA_INSTALLERS_FULL=1 node hub/tools/test-build-installers.mjs` and,
on a Mac or in CI, `ZCA_MACOS_BUNDLE_FULL=1 node
hub/tools/test-macos-bundle.mjs`.

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, running the app and tests,
  screenshots, branch naming, the PR checklist.
- [docs/ROADMAP.md](docs/ROADMAP.md): candidate features and the shipping
  loop (PR → CI → tag `v*` → Release → in-app auto-update).
- [SECURITY.md](SECURITY.md): how to report security issues privately.
