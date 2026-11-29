#!/bin/sh
# Installs the ZCode Accounts app on macOS and puts "ZCode Accounts" in
# ~/Applications. It needs Node.js (https://nodejs.org); everything else it
# sets up itself: it downloads the newest release from GitHub, installs the
# zcode-acp-server bridge, applies the bridge patches and starts the app.
# For a private repo it asks once for a GitHub token that can read it
# (also via the ZCA_GITHUB_TOKEN environment variable, to skip the prompt).
#
# Re-running it updates the app to the newest release. Your accounts, balances
# history and settings live in ~/.zcode-accounts and are kept.
# Uninstall: delete "ZCode Accounts" in ~/Applications, the folder
# ~/Library/Application Support/ZCodeAccounts, and (if you want) ~/.zcode-accounts.

set -u

REPO="Bil8l/zcode-accounts-hub"
APP_DIR="$HOME/Library/Application Support/ZCodeAccounts"
BUNDLE="$HOME/Applications/ZCode Accounts.app"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say() { printf '\n%s\n' "$*"; }

# 1. node, where installers put it
NODE=""
for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
	if [ -x "$c" ]; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
	say "node was not found."
	say "Install Node.js from https://nodejs.org (the LTS installer), then run this file again."
	open "https://nodejs.org" 2>/dev/null
	exit 1
fi
say "Using node: $NODE"

# 2. the newest release tag (a private repo answers 404 without a token)
TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)"
if [ -z "$TAG" ]; then
	say "The release list is not reachable anonymously: the repo is private, so the"
	say "installer needs a GitHub token that can read it (Contents: read)."
	say "Create one at https://github.com/settings/tokens and paste it below;"
	say "it is kept in memory only, never written anywhere."
	printf "GitHub token: "
	read -r TOKEN
	if [ -z "$TOKEN" ]; then
		say "No token given, aborting."
		exit 1
	fi
	TAG="$(curl -fsSL -H "Authorization: Bearer $TOKEN" "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)"
	if [ -z "$TAG" ]; then
		say "The token did not work (or GitHub is unreachable). Check the token and try again."
		exit 1
	fi
fi
say "Installing release $TAG"

# 3. download and unpack (the API tarball works for public and private repos)
CURL_AUTH=""
if [ -n "${TOKEN:-}" ]; then CURL_AUTH="Authorization: Bearer $TOKEN"; fi
if [ -n "$CURL_AUTH" ]; then
	if ! curl -fL -H "$CURL_AUTH" "https://api.github.com/repos/$REPO/tarball/$TAG" | tar -xzf - -C "$TMP"; then
		say "The download failed. Check your internet connection and try again."
		exit 1
	fi
else
	if ! curl -fL "https://api.github.com/repos/$REPO/tarball/$TAG" | tar -xzf - -C "$TMP"; then
		say "The download failed. Check your internet connection and try again."
		exit 1
	fi
fi
SRC="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
if [ -z "$SRC" ] || [ ! -d "$SRC/hub" ]; then
	say "Unexpected archive layout, aborting."
	exit 1
fi

# 4. replace the previous copy (data lives elsewhere, in ~/.zcode-accounts)
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"
cp -R "$SRC/." "$APP_DIR/"

# 5. the bridge, unless it is already installed (npm sits next to node)
BRIDGE_OK=0
for d in /opt/homebrew/lib/node_modules /usr/local/lib/node_modules "$HOME/.npm-global/lib/node_modules"; do
	if [ -e "$d/zcode-acp-server/dist/index.js" ]; then BRIDGE_OK=1; break; fi
done
if [ "$BRIDGE_OK" = 0 ]; then
	say "Installing the bridge (zcode-acp-server), this can take a minute..."
	if ! "$NODE" "$(dirname "$NODE")/npm" install -g zcode-acp-server; then
		say "WARNING: the bridge did not install. The app will show what is missing;"
		say "then run this in Terminal: npm install -g zcode-acp-server"
	fi
fi

# 6. bridge patches (best effort: they abort by themselves when the anchor moved)
(cd "$APP_DIR" && "$NODE" patch-zcode-acp-server.mjs) || true

# 7. the app bundle Finder and Spotlight can open
mkdir -p "$BUNDLE/Contents/MacOS"
cat > "$BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleName</key><string>ZCode Accounts</string>
	<key>CFBundleDisplayName</key><string>ZCode Accounts</string>
	<key>CFBundleExecutable</key><string>ZCode Accounts</string>
	<key>CFBundleIdentifier</key><string>com.zcode.accounts-hub</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleShortVersionString</key><string>$TAG</string>
	<key>CFBundleVersion</key><string>$TAG</string>
</dict>
</plist>
PLIST
cat > "$BUNDLE/Contents/MacOS/ZCode Accounts" <<SCRIPT
#!/bin/sh
exec "$APP_DIR/hub/ZCode Accounts.command"
SCRIPT
chmod +x "$BUNDLE/Contents/MacOS/ZCode Accounts"

# 8. start it
say "Installed. Starting the app..."
if ! open "$BUNDLE" 2>/dev/null; then
	"$APP_DIR/hub/ZCode Accounts.command"
fi
say "Done. ZCode Accounts is in ~/Applications and was started."
say "To start it at every sign-in, open the app's settings and turn on Start at login."
