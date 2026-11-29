/**
 * accounts.mjs: finding the signed-in ZCode accounts and reading their
 * balances, shared by the window (accounts-app.mjs) and the "ZCode · Auto"
 * switcher (auto-bridge.mjs), so both see the same accounts the same way.
 *
 * Accounts are discovered, not registered: the main ~/.zcode (only while it
 * holds a sign-in) plus every folder under ~/.zcode-accounts that holds a
 * signed-in .zcode tree. Balances come from balance-probe.mjs, one process per
 * account (the bridge modules it reuses fix their data paths at import time).
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lastUsed } from "./usage.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HOME = os.homedir();
// ZCA_MAIN_TREE / ZCA_ACCOUNTS_ROOT point tests at throwaway roots, so a test
// run never touches the real accounts.
export const MAIN_TREE = process.env.ZCA_MAIN_TREE || path.join(HOME, ".zcode");
export const ACCOUNTS_ROOT = process.env.ZCA_ACCOUNTS_ROOT || path.join(HOME, ".zcode-accounts");
export const HISTORY_FILE = path.join(ACCOUNTS_ROOT, "usage-history.ndjson");
export const HISTORY_DAYS = 8;
// Where the bridge and the ZCode CLI live on this computer (Windows or macOS): paths.mjs.
export { BRIDGE, ZCODE_BIN } from "./paths.mjs";
const PROBE = path.join(HERE, "balance-probe.mjs");

/** Every signed-in account tree: [{ key, folder, tree, isMain }]. */
export function discoverAccounts() {
	// The ~/.zcode tree is just another account, listed only while signed in.
	const list = [];
	if (existsSync(path.join(MAIN_TREE, "v2", "credentials.json"))) list.push({ key: "main", folder: null, tree: MAIN_TREE, isMain: true });
	let names = [];
	try {
		names = readdirSync(ACCOUNTS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
	} catch {}
	for (const name of names.sort()) {
		const tree = path.join(ACCOUNTS_ROOT, name, ".zcode");
		if (existsSync(path.join(tree, "v2", "credentials.json"))) list.push({ key: name, folder: path.join(ACCOUNTS_ROOT, name), tree, isMain: false });
	}
	return list;
}

/** One account's identity and balances (balance-probe.mjs output). */
export function probe(account) {
	return new Promise((resolve) => {
		const env = { ...process.env };
		if (account.isMain) delete env.ZCODE_HOME;
		else env.ZCODE_HOME = account.tree;
		execFile(process.execPath, [PROBE], { env, timeout: 20_000, windowsHide: true }, (err, stdout) => {
			try {
				resolve(JSON.parse(stdout.trim().split("\n").pop()));
			} catch {
				resolve({ ok: false, user: null, error: err?.killed ? "timeout" : "probe_failed" });
			}
		});
	});
}

/** Every account with its balances, probed in parallel; the same Z.AI user in a second folder gets duplicateOf. */
export async function probeAccounts() {
	const accounts = discoverAccounts();
	const results = await Promise.all(accounts.map(probe));
	const data = accounts.map((a, i) => ({ key: a.key, isMain: a.isMain, tree: a.tree, ...results[i] }));
	const seen = new Map();
	for (const a of data) {
		const id = a.user?.id;
		if (!id) continue;
		if (seen.has(id)) a.duplicateOf = seen.get(id);
		else seen.set(id, a.key);
	}
	return data;
}

/** { history: fraction left per balance ("<key>|<balance id>" -> [[ms, 0..1]]), used: last use per account (usage.mjs) }. */
export function readHistory(now = Date.now()) {
	const cutoff = now - HISTORY_DAYS * 86_400_000;
	const history = {};
	const raw = {};
	let text = "";
	try {
		text = readFileSync(HISTORY_FILE, "utf8");
	} catch {
		return { history, used: {} };
	}
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const s = JSON.parse(line);
			if (s.t < cutoff) continue;
			const k = `${s.acct}|${s.id}`;
			(history[k] ??= []).push([s.t, s.tot > 0 ? s.rem / s.tot : 0]);
			(raw[k] ??= []).push([s.t, s.rem, s.tot]);
		} catch {}
	}
	return { history, used: lastUsed(raw) };
}
