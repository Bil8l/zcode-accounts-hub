/**
 * test-settings.mjs: settings.mjs on a throwaway file (ZCA_SETTINGS_FILE).
 * Usage: node hub/tools/test-settings.mjs   (exit code 0 = all passed)
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "zca-settings-"));
const file = path.join(dir, "settings.json");
process.env.ZCA_SETTINGS_FILE = file;
const { DEFAULTS, clean, readSettings, writeSettings } = await import("../settings.mjs");

let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

try {
	check("no file: defaults (tray on, 1 min, Windows start off, auto-connect on, auto-update on, Low below 20%)", same(readSettings(), { closeToTray: true, refreshSec: 60, startWithWindows: false, autoConnect: true, autoUpdate: true, lowPct: 20 }), JSON.stringify(readSettings()));
	check("query-string values are understood", same(clean({ closeToTray: "false", refreshSec: "300", lowPct: "10" }), { closeToTray: false, refreshSec: 300, lowPct: 10 }));
	check("out-of-range and unknown values are dropped", same(clean({ refreshSec: "7", lowPct: "abc", startWithWindows: "yes", bogus: 1 }), {}));
	const after = writeSettings({ refreshSec: "120", autoConnect: "false", nonsense: "x" });
	check("a change merges into the saved settings", same(after, { ...DEFAULTS, refreshSec: 120, autoConnect: false }), JSON.stringify(after));
	check("and is read back", same(readSettings(), after));
	writeFileSync(file, "{ not json");
	check("a broken file falls back to the defaults", same(readSettings(), DEFAULTS));
	writeFileSync(file, JSON.stringify({ refreshSec: 5, lowPct: 30 }));
	check("a hand-edited file keeps only allowed values", same(readSettings(), { ...DEFAULTS, lowPct: 30 }));
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} settings checks passed.`);
process.exitCode = failures.length ? 1 : 0;
