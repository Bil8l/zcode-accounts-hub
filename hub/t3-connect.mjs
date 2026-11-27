/**
 * t3-connect.mjs — adds/removes a ZCode account as its own T3 Code provider by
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

export const T3_SETTINGS = path.join(os.homedir(), ".t3", "userdata", "settings.json");
const BACKUP = T3_SETTINGS + ".zcode-accounts.bak";
const ID_PREFIX = "zcodeAcct_";

const envValue = (inst, name) => {
	const v = (inst?.environment ?? []).find((e) => e?.name === name);
	return typeof v?.value === "string" ? v.value : undefined;
};
const norm = (p) => (p ? path.resolve(p).toLowerCase() : "");
const isZcodeBridge = (inst) =>
	inst?.driver === "acpRegistry" && (inst.config?.commandArgs ?? []).some((a) => /zcode-acp-server/i.test(String(a)));

export function instanceIdFor(accountKey) {
	const slug = accountKey.replace(/[^a-zA-Z0-9_-]/g, "").replace(/^[^a-zA-Z]+/, "") || "account";
	return (ID_PREFIX + slug).slice(0, 64);
}

function readSettings() {
	const text = readFileSync(T3_SETTINGS, "utf8");
	return { json: JSON.parse(text), mtimeMs: statSync(T3_SETTINGS).mtimeMs };
}

/** Which T3 provider (if any) runs each account. Main = a ZCode bridge with no ZCODE_HOME, or one pointed at ~/.zcode. */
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
		const match = Object.entries(instances).find(([, inst]) => {
			if (!isZcodeBridge(inst)) return false;
			const home = envValue(inst, "ZCODE_HOME");
			return a.isMain ? !home || norm(home) === norm(a.tree) : norm(home) === norm(a.tree);
		});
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
	if (statSync(T3_SETTINGS).mtimeMs !== mtimeMs) throw new Error("T3 Code changed its settings at the same moment — try again");
	if (!existsSync(BACKUP)) copyFileSync(T3_SETTINGS, BACKUP);
	renameSync(tmp, T3_SETTINGS);
}

/** Add (or re-enable) the provider for one account. The main tree connects like any other, with ZCODE_HOME at ~/.zcode. */
export function connectAccount(account, { displayName, bridge, zcodeBin }) {
	const id = instanceIdFor(account.key);
	writeSettings((json) => {
		json.providerInstances ??= {};
		json.providerInstances[id] = {
			driver: "acpRegistry",
			displayName,
			enabled: true,
			environment: [
				{ name: "ZCODE_BIN", value: zcodeBin, sensitive: false },
				{ name: "ZCODE_HOME", value: account.tree, sensitive: false },
			],
			config: { source: "local", commandPath: "node", commandArgs: [bridge] },
		};
	});
	return id;
}

/** Remove the provider that runs this account (only ones this app created, unless force). */
export function disconnectAccount(account, { force = false } = {}) {
	const st = t3Status([account])[account.key];
	if (!st?.connected) return false;
	if (!st.ours && !force) throw new Error(`"${st.displayName}" was added by hand — remove it in T3 Code settings`);
	writeSettings((json) => {
		delete json.providerInstances[st.instanceId];
		if (Array.isArray(json.favorites)) json.favorites = json.favorites.filter((f) => f?.provider !== st.instanceId);
		if (json.providerModelPreferences) delete json.providerModelPreferences[st.instanceId];
	});
	return true;
}
