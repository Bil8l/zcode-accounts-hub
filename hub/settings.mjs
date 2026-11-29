/**
 * settings.mjs: the app's settings, kept by the server because the tray and
 * the background refresh need them while the window is closed.
 *
 * File: ~/.zcode-accounts/settings.json (ZCA_SETTINGS_FILE overrides it, for
 * tests only). Unknown keys and out-of-range values are dropped on read and
 * write, so a hand-edited file can't break the app.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SETTINGS_FILE = process.env.ZCA_SETTINGS_FILE || path.join(os.homedir(), ".zcode-accounts", "settings.json");

/** Allowed values per setting; the first one is the default. */
export const CHOICES = {
	closeToTray: [true, false], // closing the window keeps the app in the tray
	refreshSec: [60, 30, 120, 300, 600],
	startWithWindows: [false, true],
	autoConnect: [true, false], // new accounts with a plan join T3 Code on their own
	autoUpdate: [true, false], // look for a new app version (GitHub Releases) at start and every 6 h
	lowPct: [20, 10, 30], // below this % left an account reads "Low"
};
export const DEFAULTS = Object.fromEntries(Object.entries(CHOICES).map(([k, v]) => [k, v[0]]));

/** Keep only known keys with allowed values. Strings from a query string ("true", "120") are accepted. */
export function clean(input) {
	const out = {};
	for (const [key, allowed] of Object.entries(CHOICES)) {
		if (!input || !(key in input)) continue;
		let v = input[key];
		if (typeof allowed[0] === "boolean" && typeof v === "string") v = v === "true" ? true : v === "false" ? false : v;
		if (typeof allowed[0] === "number" && typeof v === "string" && v.trim() !== "") v = Number(v);
		if (allowed.includes(v)) out[key] = v;
	}
	return out;
}

export function readSettings() {
	try {
		if (existsSync(SETTINGS_FILE)) return { ...DEFAULTS, ...clean(JSON.parse(readFileSync(SETTINGS_FILE, "utf8"))) };
	} catch {}
	return { ...DEFAULTS };
}

/** Merge a change into the saved settings; returns the full new settings. */
export function writeSettings(change) {
	const next = { ...readSettings(), ...clean(change) };
	const tmp = SETTINGS_FILE + ".tmp";
	writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
	renameSync(tmp, SETTINGS_FILE);
	return next;
}
