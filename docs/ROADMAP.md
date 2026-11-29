# Roadmap

Candidate features, roughly in order of interest. Everything ships through
the same loop (setup in CONTRIBUTING.md):

> PR → CI (Windows, macOS, Linux · Node 20, plus the macOS bundle job) →
> merge into `main` → build locally with
> `node hub/tools/build-installers.mjs --release`: the app zip
> (`zcode-accounts-<semver>.zip`), `SHA256SUMS.txt`, the Windows setup exe
> (`ZCode-Accounts-Setup-<semver>.exe`) and the macOS app bundles, one
> Finder-native drag-and-drop zip per architecture with the embedded Node
> runtime (`ZCode-Accounts-<semver>-macOS-arm64.zip`,
> `ZCode-Accounts-<semver>-macOS-x64.zip`) are built, verified and published
> as the GitHub Release `v<semver>` → the app's auto-update picks the zip up
> and swaps it inside the installed app, bundle or not.

## Candidates

- **In-app auto-update**: check the latest GitHub Release against `VERSION`,
  verify the download against `SHA256SUMS.txt`, then swap the app in place.
  This is what ties the rest of the roadmap to the release loop above.
- **Quota dashboard**: per-day / per-week usage aggregates from
  `usage-history.ndjson`, shown in the Accounts tab.
- **Burn-rate alerts**: reuse the forecast math (`hub/static/forecast.js`)
  to warn before an account runs out mid-chat.
- **Scheduled balance refresh**: a background probe so the list is fresh
  without a manual refresh click.
- **Multi-machine sync**: share labels and used-up marks between machines
  that run the hub.
- **Linux tray**: an AppIndicator counterpart to `hub/tray.ps1` (its test
  is currently local-only; see CONTRIBUTING.md).
