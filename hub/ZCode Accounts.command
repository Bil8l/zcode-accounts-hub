#!/bin/sh
# ZCode Accounts for macOS, double-clickable.
# Starts the app in the background and opens its window (the server opens the
# window itself once it is up). When it is already running, the new start sees
# the port taken and asks the running server for another window instead.
# "Start at login" in the app's settings starts it in the background on every
# sign-in without this file.
#
# First run: macOS may ask you to confirm opening a file that came from the
# internet (right-click, Open). The small Terminal window shows "[Process
# completed]" and can be closed; the app itself keeps running in the background.

cd "$(dirname "$0")" || exit 1

# Finder gives a script almost no PATH, so look where installers put node.
NODE=""
for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
	if [ -x "$c" ]; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
	echo "node was not found. Install Node.js from https://nodejs.org and run this again."
	exit 1
fi

mkdir -p "$HOME/.zcode-accounts"
nohup "$NODE" hub/accounts-app.mjs >>"$HOME/.zcode-accounts/launch.log" 2>&1 &
