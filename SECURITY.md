# Security policy

## Reporting a vulnerability

This is a local personal-tooling project: the app serves only
`127.0.0.1:47321` and talks to the Z.AI web API with your own accounts'
credentials. If you find a security problem (for example anything that
would expose credentials beyond this machine, or a way for a remote page to
reach the local server), please report it privately instead of opening a
public issue:

- Open a private security advisory at
  <https://github.com/Bil8l/zcode-accounts-hub/security/advisories/new>.

## Scope

In scope:

- Credential handling under `~/.zcode` and `~/.zcode-accounts`
- The local server on `127.0.0.1:47321` and its static assets (`hub/static/`)
- The auto-bridge (`hub/auto-bridge.mjs`) and account switching

Out of scope (report to the respective project):

- T3 Code itself, `zcode-acp-server`, or the Z.AI service
