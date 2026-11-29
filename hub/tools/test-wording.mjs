/**
 * test-wording.mjs: fails if an em dash, en dash or curly quote is back in
 * any file the app is built from (its text, its server messages, and the
 * comments around them). The motion toolkit files are left out on purpose:
 * they belong to the motion work.
 *
 * Usage: node hub/tools/test-wording.mjs   (exit code 0 = clean)
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FILES = [
	"accounts-app.html", "accounts-app.mjs", "t3-connect.mjs", "labels.mjs", "demo-data.mjs", "settings.mjs", "usage.mjs", "paths.mjs",
	"tray.ps1", "ZCode Accounts.vbs", "ZCode Accounts.command", "balance-probe.mjs", "accounts.mjs", "auto-bridge.mjs", "auto-pick.mjs", "auto-disconnect.mjs", "used-up.mjs", "quota-error.mjs", "safe-remove.mjs", "setup-account.mjs", "screenshot.mjs",
	"static/app.js", "static/app.css", "static/forecast.js", "static/rank.js",
	"../Install-ZCode-Accounts-macOS.command", "../Install-ZCode-Accounts-Windows.cmd",
	"../README.md",
];
const BAD = /[—–“”‘’]/;
const NAMES = { "—": "em dash", "–": "en dash", "“": "curly quote", "”": "curly quote", "‘": "curly quote", "’": "curly quote" };

const hits = [];
for (const rel of FILES) {
	readFileSync(path.join(HUB, rel), "utf8").split("\n").forEach((line, i) => {
		const m = line.match(BAD);
		if (m) hits.push(`${rel}:${i + 1}  ${NAMES[m[0]]}: ${line.trim().slice(0, 100)}`);
	});
}
console.log(hits.length ? `${hits.length} line(s) to fix:\n${hits.join("\n")}` : `No dashes or curly quotes in ${FILES.length} app files.`);
process.exitCode = hits.length ? 1 : 0;
