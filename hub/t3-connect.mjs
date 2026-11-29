/**
 * t3-connect.mjs: adds/removes a ZCode account as its own T3 Code provider by
 * editing T3's settings.json (~/.t3/userdata/settings.json).
 *
 * Why editing the file is safe (verified in T3's server code): the server
 * watches settings.json and reloads it on change (100 ms debounce), and every
 * write it makes re-reads the file first, so an external atomic edit is picked
 * up live and never clobbered. Values written here are folder paths, not
 * secrets, so they are stored as plain (sensitive: false) environment values.
 *
 * Instances created here use the id prefix "zcodeAcct_" so they can be told
 * apart from providers the user added by hand.
 */
import { copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// ZCA_T3_SETTINGS points the tests at a throwaway copy; never set it in normal use.
export const T3_SETTINGS = process.env.ZCA_T3_SETTINGS || path.join(os.homedir(), ".t3", "userdata", "settings.json");
const BACKUP = T3_SETTINGS + ".zcode-accounts.bak";
const ID_PREFIX = "zcodeAcct_";

const envValue = (inst, name) => {
	const v = (inst?.environment ?? []).find((e) => e?.name === name);
	return typeof v?.value === "string" ? v.value : undefined;
};
const norm = (p) => (p ? path.resolve(p).toLowerCase() : "");
const isZcodeBridge = (inst) =>
	inst?.driver === "acpRegistry" && !/auto-bridge\.mjs$/i.test(String(inst.config?.commandArgs?.[0] ?? "")) && (inst.config?.commandArgs ?? []).some((a) => /zcode-acp-server/i.test(String(a)));

export function instanceIdFor(accountKey) {
	const slug = accountKey.replace(/[^a-zA-Z0-9_-]/g, "").replace(/^[^a-zA-Z]+/, "") || "account";
	return (ID_PREFIX + slug).slice(0, 64);
}

function readSettings() {
	const text = readFileSync(T3_SETTINGS, "utf8");
	return { json: JSON.parse(text), mtimeMs: statSync(T3_SETTINGS).mtimeMs };
}

/**
 * Every ZCode bridge in T3's settings that runs this account. For ~/.zcode
 * that includes T3 Code's built-in "ZCode" provider, which sets no ZCODE_HOME.
 */
function bridgesFor(account, instances) {
	return Object.entries(instances).filter(([, inst]) => {
		if (!isZcodeBridge(inst)) return false;
		const home = envValue(inst, "ZCODE_HOME");
		return account.isMain ? !home || norm(home) === norm(account.tree) : norm(home) === norm(account.tree);
	});
}

/**
 * Which T3 provider (if any) runs each account. A provider this app made wins.
 * A built-in one counts only while it is on: Disconnect turns it off rather
 * than deleting something the user set up by hand.
 */
export function t3Status(accounts) {
	if (!existsSync(T3_SETTINGS)) return {};
	let instances = {};
	try {
		instances = readSettings().json.providerInstances ?? {};
	} catch {
		return {};
	}
	const out = {};
	for (const a of accounts) {
		const all = bridgesFor(a, instances);
		const match = all.find(([id]) => id.startsWith(ID_PREFIX)) ?? all.find(([, inst]) => inst.enabled !== false);
		out[a.key] = match
			? { connected: true, instanceId: match[0], displayName: match[1].displayName ?? match[0], enabled: match[1].enabled !== false, ours: match[0].startsWith(ID_PREFIX) }
			: { connected: false };
	}
	return out;
}

function writeSettings(mutate) {
	const { json, mtimeMs } = readSettings();
	mutate(json);
	const tmp = T3_SETTINGS + ".zcode-accounts.tmp";
	writeFileSync(tmp, JSON.stringify(json, null, 2) + "\n", "utf8");
	JSON.parse(readFileSync(tmp, "utf8"));
	// T3 may have saved in between: start over rather than overwrite its change.
	if (statSync(T3_SETTINGS).mtimeMs !== mtimeMs) throw new Error("T3 Code saved its settings at the same moment. Try again.");
	if (!existsSync(BACKUP)) copyFileSync(T3_SETTINGS, BACKUP);
	renameSync(tmp, T3_SETTINGS);
}

/**
 * Add (or re-enable) this app's provider for one account. ~/.zcode connects
 * like any other folder, with ZCODE_HOME set. Any other bridge on the same
 * account (T3 Code's built-in "ZCode") is turned off in the same write, so
 * one account never shows up as two providers. `executable` is the node
 * command T3 Code should start ("node" unless given; macOS apps started at
 * login need an absolute path, see paths.mjs nodeCommand()).
 */
export function connectAccount(account, { displayName, bridge, zcodeBin, executable }) {
	const id = instanceIdFor(account.key);
	writeSettings((json) => {
		json.providerInstances ??= {};
		for (const [otherId, inst] of bridgesFor(account, json.providerInstances)) if (otherId !== id) inst.enabled = false;
		json.providerInstances[id] = {
			driver: "acpRegistry",
			displayName,
			enabled: true,
			environment: [
				{ name: "ZCODE_BIN", value: zcodeBin, sensitive: false },
				{ name: "ZCODE_HOME", value: account.tree, sensitive: false },
			],
			config: { source: "local", commandPath: executable ?? "node", commandArgs: [bridge] },
		};
	});
	return id;
}

/* ---------- "ZCode · Auto": one provider that picks the account per chat (auto-bridge.mjs) ---------- */
export const AUTO_ID = "zcodeAuto";
export const AUTO_NAME = "ZCode · Auto";

/** { connected, enabled } for the Auto provider. It runs auto-bridge.mjs, never the bridge itself, so the per-account rules above never see it. */
export function autoStatus() {
	if (!existsSync(T3_SETTINGS)) return { connected: false };
	try {
		const inst = readSettings().json.providerInstances?.[AUTO_ID];
		return inst ? { connected: true, enabled: inst.enabled !== false, displayName: inst.displayName ?? AUTO_NAME } : { connected: false };
	} catch {
		return { connected: false };
	}
}

/** Add (or refresh) the Auto provider. No ZCODE_HOME: the switcher sets it per chat. */
export function connectAuto({ script, zcodeBin, executable }) {
	writeSettings((json) => {
		json.providerInstances ??= {};
		json.providerInstances[AUTO_ID] = {
			driver: "acpRegistry",
			displayName: AUTO_NAME,
			enabled: true,
			environment: [{ name: "ZCODE_BIN", value: zcodeBin, sensitive: false }],
			config: { source: "local", commandPath: executable ?? "node", commandArgs: [script] },
		};
	});
	return AUTO_ID;
}

/** Remove the Auto provider (and its favorite / model preference). The per-account providers stay. */
export function disconnectAuto() {
	if (!autoStatus().connected) return false;
	writeSettings((json) => {
		delete json.providerInstances[AUTO_ID];
		if (Array.isArray(json.favorites)) json.favorites = json.favorites.filter((f) => f?.provider !== AUTO_ID);
		if (json.providerModelPreferences) delete json.providerModelPreferences[AUTO_ID];
	});
	return true;
}

/**
 * Take this account out of T3 Code. Providers this app made are deleted; a
 * provider the user set up by hand (the built-in "ZCode") is only turned off,
 * so it can be turned back on in T3 Code's settings.
 */
export function disconnectAccount(account) {
	const st = t3Status([account])[account.key];
	if (!st?.connected) return false;
	writeSettings((json) => {
		for (const [id, inst] of bridgesFor(account, json.providerInstances ?? {})) {
			if (!id.startsWith(ID_PREFIX)) {
				inst.enabled = false;
				continue;
			}
			delete json.providerInstances[id];
			if (Array.isArray(json.favorites)) json.favorites = json.favorites.filter((f) => f?.provider !== id);
			if (json.providerModelPreferences) delete json.providerModelPreferences[id];
		}
	});
	return true;
}
