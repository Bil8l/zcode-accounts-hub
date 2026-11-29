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
  Node 20, plus a macos-latest job that builds and exercises the macOS
  drag-and-drop bundle) and must pass before merge.
- A maintainer (see CODEOWNERS) reviews and merges.

## Releases

Releases are built locally, no CI jobs involved. From a clean checkout:

```
node hub/tools/build-installers.mjs --release
```

builds, verifies and publishes: `zcode-accounts-<semver>.zip` plus
`SHA256SUMS.txt`, the Windows setup executable
(`ZCode-Accounts-Setup-<semver>.exe`) and the macOS app bundles, one Finder
zip per architecture (`ZCode-Accounts-<semver>-macOS-arm64.zip`,
`ZCode-Accounts-<semver>-macOS-x64.zip`), then creates the GitHub Release
`v<semver>` with auto-generated notes via `gh` (it must be signed in, and it
refuses an existing `v<semver>` tag). Without `--release` the same command
builds into `dist/` and stops there. The asset-name contract
(`zcode-accounts-<semver>.zip`, `SHA256SUMS.txt`) is what the app's
auto-update consumes. See [docs/ROADMAP.md](docs/ROADMAP.md) for how a
release reaches the app.

Honest limits of the artifacts:

- The setup exe is a Node single executable: it needs Node >= 20.12 to
  build, builds on Windows, and runs without any Node on the machine it
  installs to. It is not code-signed: SmartScreen shows "More info, Run
  anyway" on the first double-click.
- The macOS bundles build on any host: the zip is written by hand with the
  Unix modes in every entry, so Finder restores the executable bits on
  extraction no matter which host built it. Each bundle embeds the official
  Node.js runtime for its architecture (fetched from nodejs.org and verified
  against that release's published `SHASUMS256.txt`, pinned in
  `EMBEDDED_NODE_VERSION`), so the Mac needs no Node of its own. The apps
  are not code-signed: the first open is right-click, Open. The launcher
  inside prefers the embedded runtime and falls back to a system Node.js
  with a clear message if the runtime is gone; `--check` on the launcher
  prints what it resolved. Updates swap only the app tree inside the bundle,
  so the launcher and the embedded runtime survive every in-app update.

The script's fast logic (parsing, naming, checksums, containers) runs in CI
on all three platforms through `hub/tools/test-build-installers.mjs`. The
slow full build and the scripted install run locally only:

```
ZCA_INSTALLERS_FULL=1 node hub/tools/test-build-installers.mjs
```

It builds into temp folders (this includes downloading the pinned Node
runtimes from nodejs.org; copies are cached under the system temp dir and
re-verified against their checksums on reuse) and installs the setup exe
into a temp `--dir` with `--no-shortcuts --no-launch --no-bridge`, so
nothing outside temp is touched.

The updater's path through the bundle layout is verified headlessly on every
platform (`hub/tools/test-updater-bundle.mjs`: swap, backup, rollback,
deferred swap, next launch), and the real bundle is exercised on macOS in
the CI workflow's macos-latest bundle job
(`hub/tools/test-macos-bundle.mjs`; run it locally on a Mac with
`ZCA_MACOS_BUNDLE_FULL=1 node hub/tools/test-macos-bundle.mjs`).
