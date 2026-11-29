# Contributing

Thanks for helping improve ZCode Accounts Hub. The app is intentionally
zero-dependency: plain Node.js (`hub/*.mjs`) plus static front-end files
(`hub/static/`), so there is nothing to install and nothing to build.

## Setup

- Node.js >= 18 (20 recommended).
- Clone the repo. No `npm install` (there are no dependencies).

## Run the app

```
npm start
```

(equivalent to `node hub/accounts-app.mjs`)

## Run the tests

```
npm test
```

runs the four core suites (auto-pick, auto-bridge, forecast, rank). CI runs
every `hub/tools/test-*.mjs` it finds, so new tests are picked up
automatically: name a new test `hub/tools/test-<thing>.mjs` and make it a
plain Node script that exits non-zero on failure. Keep the app
zero-dependency (CI never runs `npm install`).

Two GUI tests are local-only: CI skips them (listed in the SKIP map in
`.github/workflows/run-tests.mjs`) because they are timing-sensitive and
would fail under CI load:

- `hub/tools/test-motion.mjs`: drives headless Microsoft Edge; one check
  polls with a 1.5 s window that missed in ~half of the runs under load.
- `hub/tools/test-tray.mjs`: drives the tray via PowerShell + WinForms;
  fixed 300 ms waits missed once in three local runs.

Run them locally (`node hub/tools/test-motion.mjs`,
`node hub/tools/test-tray.mjs`) before merging UI-motion or tray changes.
When a test is made reliable (widen the windows), remove it from the SKIP
map and CI picks it up again automatically.

## Screenshots

```
node hub/screenshot.mjs <outDir>
```

renders the app in demo mode and saves a PNG of every tab in dark and light.
Re-render when you change the UI and attach the new screenshots to your PR.

## Branches and pull requests

- Branch from `main`; name branches `feature/<short-name>` or
  `fix/<short-name>`.
- Keep PRs focused. CI runs on every PR (Windows, macOS and Linux runners,
  Node 20) and must pass before merge.
- A maintainer (see CODEOWNERS) reviews and merges.

## Releases

Releases are built locally, no CI jobs involved. From a clean checkout:
`node hub/tools/build-installers.mjs --release` builds
`zcode-accounts-<semver>.zip` plus `SHA256SUMS.txt`, a Windows setup
executable and a macOS app bundle, then creates the GitHub Release
`v<semver>` with auto-generated notes via `gh`. The asset-name contract
(`zcode-accounts-<semver>.zip`, `SHA256SUMS.txt`) is what the app's
auto-update consumes. See [docs/ROADMAP.md](docs/ROADMAP.md) for how a
release reaches the app.
