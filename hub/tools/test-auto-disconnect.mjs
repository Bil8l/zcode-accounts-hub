/**
 * test-auto-disconnect.mjs: the automatic T3 Code disconnect / reconnect of
 * used-up accounts (hub/auto-disconnect.mjs), against a throwaway copy of T3
 * Code's settings.json (ZCA_T3_SETTINGS) and a throwaway marks file. No real
 * account, balance or T3 Code setting is read or written.
 *
 * Checks: the marks file round-trips and reads a missing or corrupt one as {},
 * the sweep puts a waited-out account back in with the name the app's Connect
 * button would use, finishes a disconnect whose write lost its race (built-in
 * providers are turned off, not deleted), respects a choice already made
 * (connected again, or the account gone), and waits for offline accounts and
 * duplicate folders.
 *
 * Run: node hub/tools/test-auto-disconnect.mjs   (exit code 0 = all passed)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "zca-autodisc-"));
const file = path.join(dir, "settings.json");
const marks = path.join(dir, "auto-disconnect.json");
process.env.ZCA_T3_SETTINGS = file;
process.env.ZCA_AUTO_DISCONNECT_FILE = marks;
const { readAutoDisconnected, markAutoDisconnected, clearAutoDisconnected, sweepAutoDisconnect } = await import("../auto-disconnect.mjs");

const BRIDGE = "C:\\npm\\node_modules\\zcode-acp-server\\dist\\index.js";
const MAIN = { key: "main", isMain: true, tree: path.join(os.homedir(), ".zcode") };
const acct = (key, extra = {}) => ({ key, isMain: false, tree: path.join(dir, key, ".zcode"), ok: true, user: { id: `u-${key}`, name: key.toUpperCase() }, ...extra });
const K1 = acct("k1");
const OFF = acct("offline", { ok: false, error: "timeout" });
const DUP = acct("dup", { duplicateOf: "k1" });
const ACCOUNTS = [MAIN, K1, OFF, DUP];
const builtIn = { driver: "acpRegistry", displayName: "ZCode", enabled: true, environment: [{ name: "ZCODE_BIN", value: "" }], config: { source: "local", commandPath: "node", commandArgs: [BRIDGE] } };
const ours = (key, tree, name) => ({
	driver: "acpRegistry",
	displayName: name,
	enabled: true,
	environment: [
		{ name: "ZCODE_BIN", value: "zcode.cjs" },
		{ name: "ZCODE_HOME", value: tree },
	],
	config: { source: "local", commandPath: "node", commandArgs: [BRIDGE] },
});
const INFO = { bridge: BRIDGE, zcodeBin: "zcode.cjs", executable: "node" };
const LABELS = { k1: "K-One" };

const write = (json) => writeFileSync(file, JSON.stringify(json, null, 2));
const read = () => JSON.parse(readFileSync(file, "utf8"));
const setMarks = (map) => writeFileSync(marks, JSON.stringify(map, null, 2));
const reset = (instances = {}) => {
	write({ providerInstances: { acpRegistry_local_acp: builtIn, ...instances }, favorites: [] });
	writeFileSync(marks, "{}");
};

let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};

try {
	/* marks file: round-trip and tolerance */
	reset();
	const until = Date.now() + 60_000;
	const stored = markAutoDisconnected("k1", until);
	check("mark keeps the given wait", stored === until && readAutoDisconnected().k1 === until, JSON.stringify(readAutoDisconnected()));
	check("a wait in the past is stored as now", markAutoDisconnected("k1", Date.now() - 5) <= Date.now());
	check("clear removes the mark and says so", clearAutoDisconnected("k1") === true && readAutoDisconnected().k1 === undefined);
	check("clear without a mark says no", clearAutoDisconnected("k1") === false);
	writeFileSync(marks, "not json");
	check("a corrupt marks file reads as {}", JSON.stringify(readAutoDisconnected()) === "{}");
	setMarks({ k1: [1, 2] });
	check("a wrong-shaped entry is dropped", JSON.stringify(readAutoDisconnected()) === "{}");

	/* sweep: a waited-out account goes back in, named like the app's Connect button */
	reset();
	setMarks({ k1: Date.now() - 1000 });
	const events = [];
	const out = sweepAutoDisconnect({ accounts: ACCOUNTS, labels: LABELS, info: INFO, log: (e) => events.push(e) });
	let json = read();
	const inst = json.providerInstances.zcodeAcct_k1;
	check("the waited-out account is connected again", out.reconnected.join() === "k1" && inst?.enabled === true, JSON.stringify(out));
	check("its provider is named after the nickname", inst?.displayName === "ZCode · K-One", inst?.displayName);
	check("its provider points ZCODE_HOME at the account tree", inst?.environment.some((e) => e.name === "ZCODE_HOME" && e.value === K1.tree));
	check("its provider starts the given node command", inst?.config.commandPath === "node" && inst?.config.commandArgs[0] === BRIDGE);
	check("the built-in provider is left alone", json.providerInstances.acpRegistry_local_acp?.enabled === true);
	check("the mark is dropped once it is back", readAutoDisconnected().k1 === undefined);
	check("the sweep logs the reconnect", events.some((e) => e.event === "t3-in" && e.acct === "k1" && e.name === "K-One"), JSON.stringify(events));

	/* sweep: a wait still running leaves the account out */
	reset();
	setMarks({ k1: Date.now() + 60_000 });
	const out2 = sweepAutoDisconnect({ accounts: ACCOUNTS, labels: LABELS, info: INFO });
	check("a running wait stays out of T3 Code", out2.reconnected.length === 0 && !read().providerInstances.zcodeAcct_k1);
	check("its mark is kept for later", readAutoDisconnected().k1 > Date.now());

	/* sweep: a disconnect whose write lost its race is finished */
	reset({ zcodeAcct_k1: ours("k1", K1.tree, "ZCode · K-One") });
	setMarks({ k1: Date.now() + 60_000 });
	const out3 = sweepAutoDisconnect({ accounts: ACCOUNTS, labels: LABELS, info: INFO });
	json = read();
	check("the lost disconnect is finished while the wait runs", out3.disconnected.join() === "k1" && !json.providerInstances.zcodeAcct_k1, JSON.stringify(out3));
	check("the finished account keeps its mark", readAutoDisconnected().k1 > Date.now());

	/* sweep: the same for a hand-made provider (turned off, never deleted) */
	reset();
	setMarks({ main: Date.now() + 60_000 });
	sweepAutoDisconnect({ accounts: ACCOUNTS, labels: {}, info: INFO });
	json = read();
	check("a built-in provider is turned off instead of deleted", json.providerInstances.acpRegistry_local_acp?.enabled === false, JSON.stringify(json.providerInstances.acpRegistry_local_acp));
	check("and the main account keeps its mark", readAutoDisconnected().main > Date.now());

	/* sweep: an account that is back already (by hand) only loses its mark */
	reset({ zcodeAcct_k1: ours("k1", K1.tree, "ZCode · K-One") });
	setMarks({ k1: Date.now() - 1000 });
	const out4 = sweepAutoDisconnect({ accounts: ACCOUNTS, labels: LABELS, info: INFO });
	json = read();
	check("a manually reconnected account is not touched twice", out4.reconnected.length === 0 && json.providerInstances.zcodeAcct_k1?.enabled === true, JSON.stringify(out4));
	check("its spent mark is dropped", readAutoDisconnected().k1 === undefined && out4.cleared.join() === "k1");

	/* sweep: a mark for an account that no longer exists is dropped */
	reset();
	setMarks({ ghost: Date.now() - 1000 });
	const out5 = sweepAutoDisconnect({ accounts: ACCOUNTS, labels: {}, info: INFO });
	check("a gone account's mark is dropped", out5.cleared.join() === "ghost" && JSON.stringify(readAutoDisconnected()) === "{}");

	/* sweep: offline accounts and duplicates wait for a later sweep */
	reset();
	setMarks({ offline: Date.now() - 1000, dup: Date.now() - 1000 });
	const out6 = sweepAutoDisconnect({ accounts: ACCOUNTS, labels: {}, info: INFO });
	json = read();
	check("an offline account is not connected", out6.reconnected.length === 0 && !json.providerInstances.zcodeAcct_offline);
	check("a duplicate folder is not connected either", !json.providerInstances.zcodeAcct_dup);
	check("both keep their marks for the next sweep", readAutoDisconnected().offline !== undefined && readAutoDisconnected().dup !== undefined, JSON.stringify(readAutoDisconnected()));

	/* sweep: nothing marked, nothing done */
	reset({ zcodeAcct_k1: ours("k1", K1.tree, "ZCode · K-One") });
	writeFileSync(marks, "{}");
	const before = read();
	const out7 = sweepAutoDisconnect({ accounts: ACCOUNTS, labels: {}, info: INFO });
	check("no marks, no changes", out7.reconnected.length + out7.disconnected.length + out7.cleared.length === 0 && JSON.stringify(read()) === JSON.stringify(before));
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} auto-disconnect checks passed.`);
process.exitCode = failures.length ? 1 : 0;
