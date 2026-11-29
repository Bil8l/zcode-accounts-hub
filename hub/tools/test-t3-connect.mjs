/**
 * test-t3-connect.mjs: connect / disconnect rules against a throwaway copy of
 * T3 Code's settings.json (ZCA_T3_SETTINGS). The real settings are never read
 * or written.
 *
 * Usage: node hub/tools/test-t3-connect.mjs   (exit code 0 = all passed)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "zca-t3-"));
const file = path.join(dir, "settings.json");
process.env.ZCA_T3_SETTINGS = file;
const { t3Status, connectAccount, disconnectAccount, autoStatus, connectAuto, disconnectAuto, AUTO_ID } = await import("../t3-connect.mjs");

const BRIDGE = "C:\\npm\\node_modules\\zcode-acp-server\\dist\\index.js";
const MAIN = { key: "main", isMain: true, tree: path.join(os.homedir(), ".zcode") };
const OTHER = { key: "acct-1", isMain: false, tree: "C:\\acc\\acct-1\\.zcode" };
const builtIn = { driver: "acpRegistry", displayName: "ZCode", enabled: true, environment: [{ name: "ZCODE_BIN", value: "" }], config: { source: "local", commandPath: "node", commandArgs: [BRIDGE] } };
const write = (json) => writeFileSync(file, JSON.stringify(json, null, 2));
const read = () => JSON.parse(readFileSync(file, "utf8"));
const opts = { displayName: "ZCode · Lev", bridge: BRIDGE, zcodeBin: "zcode.cjs" };

let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};

try {
	write({ providerInstances: { acpRegistry_local_acp: builtIn, claudeAgent: { driver: "claudeAgent" } }, favorites: [{ provider: "acpRegistry_local_acp" }] });

	let st = t3Status([MAIN, OTHER]);
	check("main account shows as connected through the built-in provider", st.main.connected && st.main.instanceId === "acpRegistry_local_acp" && !st.main.ours);
	check("an account with no provider shows as not connected", st["acct-1"].connected === false);

	disconnectAccount(MAIN);
	let json = read();
	check("Disconnect turns the built-in provider off instead of deleting it", json.providerInstances.acpRegistry_local_acp?.enabled === false);
	check("Disconnect leaves the built-in's favorites alone", json.favorites.length === 1);
	check("main account reads as not connected once the built-in is off", t3Status([MAIN]).main.connected === false);

	json.providerInstances.acpRegistry_local_acp.enabled = true;
	write(json);
	const id = connectAccount(MAIN, opts);
	json = read();
	check("Connect gives the main account its own provider", id === "zcodeAcct_main" && json.providerInstances.zcodeAcct_main?.enabled === true);
	check("that provider points ZCODE_HOME at ~/.zcode", json.providerInstances.zcodeAcct_main.environment.some((e) => e.name === "ZCODE_HOME" && e.value === MAIN.tree));
	check("Connect turns the built-in provider off in the same write", json.providerInstances.acpRegistry_local_acp.enabled === false);
	st = t3Status([MAIN]).main;
	check("status prefers the app's own provider", st.instanceId === "zcodeAcct_main" && st.ours === true && st.displayName === "ZCode · Lev");
	check("other providers are untouched", json.providerInstances.claudeAgent?.driver === "claudeAgent");

	disconnectAccount(MAIN);
	json = read();
	check("Disconnect deletes the app's own provider", !json.providerInstances.zcodeAcct_main);
	check("the built-in provider stays, still off", json.providerInstances.acpRegistry_local_acp?.enabled === false);
	check("main account reads as not connected", t3Status([MAIN]).main.connected === false);

	connectAccount(OTHER, { ...opts, displayName: "ZCode · other" });
	check("a regular account connects to its own provider", t3Status([OTHER])["acct-1"].instanceId === "zcodeAcct_acct-1");
	check("connecting another account doesn't touch the built-in", read().providerInstances.acpRegistry_local_acp.enabled === false);

	/* ZCode · Auto: its own provider, never taken for the main account's bridge */
	const AUTO_SCRIPT = "C:\\Users\\me\\AppData\\Roaming\\t3code-zcode-patch\\hub\\auto-bridge.mjs";
	check("Auto starts out not connected", autoStatus().connected === false);
	connectAuto({ script: AUTO_SCRIPT, zcodeBin: "zcode.cjs" });
	json = read();
	const auto = json.providerInstances[AUTO_ID];
	check("Connect Auto adds a provider that runs the switcher", auto?.enabled === true && auto.config.commandArgs[0] === AUTO_SCRIPT && auto.displayName === "ZCode · Auto");
	check("the Auto provider sets no ZCODE_HOME (the switcher picks it)", !auto.environment.some((e) => e.name === "ZCODE_HOME"));
	check("Auto is not mistaken for the main account's bridge", t3Status([MAIN]).main.connected === false && t3Status([MAIN]).main.instanceId === undefined);
	connectAccount(MAIN, opts);
	disconnectAccount(MAIN);
	check("connecting and disconnecting the main account leaves Auto on", read().providerInstances[AUTO_ID]?.enabled === true);
	json = read();
	json.favorites = [...(json.favorites ?? []), { provider: AUTO_ID }];
	write(json);
	disconnectAuto();
	json = read();
	check("Disconnect Auto removes it and its favorite", !json.providerInstances[AUTO_ID] && !json.favorites.some((f) => f.provider === AUTO_ID));
	check("Disconnect Auto leaves the account providers alone", json.providerInstances["zcodeAcct_acct-1"]?.enabled === true);

	/* The node command T3 Code starts (macOS needs an absolute path there) */
	connectAccount(OTHER, { ...opts, executable: "/opt/homebrew/bin/node" });
	check("Connect writes the given node command into T3's settings", read().providerInstances["zcodeAcct_acct-1"].config.commandPath === "/opt/homebrew/bin/node");
	connectAuto({ script: AUTO_SCRIPT, zcodeBin: "zcode.cjs", executable: "/usr/local/bin/node" });
	check("Connect Auto writes the given node command too", read().providerInstances[AUTO_ID].config.commandPath === "/usr/local/bin/node");
	connectAccount(OTHER, opts);
	check("without one it stays plain \"node\"", read().providerInstances["zcodeAcct_acct-1"].config.commandPath === "node");
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} t3-connect checks passed.`);
process.exitCode = failures.length ? 1 : 0;
