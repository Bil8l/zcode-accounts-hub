/**
 * test-auto-bridge.mjs: the "ZCode · Auto" switcher (hub/auto-bridge.mjs) end
 * to end, with a stand-in bridge and made-up accounts in a temp folder. No
 * real account, balance or T3 Code setting is read or written.
 *
 * Checks: the right account runs (ZCODE_HOME), messages pass through byte for
 * byte both ways, a quota stop marks the account and names the next one, the
 * next chat runs on that one, "all used up" is answered with the reason, and
 * the bridge never outlives the switcher (closed stdin, or killed outright).
 * A quota stop also disconnects the account's own T3 Code provider (never the
 * account), and a chat whose account's wait ended connects it back.
 *
 * Run: node hub/tools/test-auto-bridge.mjs   (exit 0 when all pass)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = mkdtempSync(path.join(os.tmpdir(), "zca-auto-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, cond, extra = "") => {
	if (cond) console.log("ok  -", name);
	else {
		failed++;
		console.log("FAIL -", name, extra);
	}
};

// Stand-in bridge: records its pid and ZCODE_HOME, answers like the real one; "quota" accounts fail every prompt for quota.
const STANDIN = path.join(dir, "standin.mjs");
writeFileSync(STANDIN, `
import { appendFileSync } from "node:fs";
const home = process.env.ZCODE_HOME;
appendFileSync(${JSON.stringify(path.join(dir, "runs.ndjson"))}, JSON.stringify({ pid: process.pid, home }) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
	buf += c;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const line = buf.slice(0, i); buf = buf.slice(i + 1);
		const m = JSON.parse(line);
		const out = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
		if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
		else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-1" } });
		else if (m.method === "echo/raw") process.stdout.write('{"jsonrpc":"2.0","method":"x/raw","params":{"keep":  "spacing"}}\\n');
		else if (m.method === "session/prompt") {
			if (home.includes("quota")) out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "ZCode turn failed: limit", data: { type: "zcode_turn_failed", reason: "rate_limited", statusCode: 429, providerCode: "1308", retryable: false } } });
			else if (home.includes("broken")) out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "ZCode turn failed: model not found", data: { providerCode: "1211" } } });
			else { out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } } }); out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }); }
		}
	}
});
setInterval(() => {}, 1 << 30);
`);

const NOW = Date.now();
const sec = (ms) => Math.floor(ms / 1000);
const grant = (id, endsInH) => ({ id, period: "one_time", remaining: 100e6, total: 300e6, expiresAt: sec(NOW + endsInH * 3_600_000), periodEnd: sec(NOW + endsInH * 3_600_000) });
const acct = (key, name, endsInH) => ({ key, ok: true, isMain: false, tree: path.join(dir, key, ".zcode"), user: { id: `u-${key}`, name }, balances: [grant(`g-${key}`, endsInH)] });
const ACCOUNTS = path.join(dir, "accounts.json");
const USED_UP = path.join(dir, "used-up.json");
const LOG = path.join(dir, "auto-switch.log");
const T3_SETTINGS = path.join(dir, "settings.json");
const MARKS = path.join(dir, "auto-disconnect.json");
const env = { ...process.env, ZCA_AUTO_BRIDGE: STANDIN, ZCA_AUTO_ACCOUNTS: ACCOUNTS, ZCA_USED_UP_FILE: USED_UP, ZCA_AUTO_LOG: LOG, ZCA_AUTO_CACHE: path.join(dir, "cache.json"), ZCA_LABELS_FILE: path.join(dir, "labels.json"), ZCA_T3_SETTINGS: T3_SETTINGS, ZCA_AUTO_DISCONNECT_FILE: MARKS };
const runs = () => (existsSync(path.join(dir, "runs.ndjson")) ? readFileSync(path.join(dir, "runs.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Start the switcher; returns helpers to send lines and wait for replies. */
function start() {
	const p = spawn(process.execPath, [path.join(HUB, "auto-bridge.mjs")], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	const got = [];
	let buf = "";
	let err = "";
	p.stdout.setEncoding("utf8");
	p.stdout.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { got.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
	p.stderr.on("data", (c) => (err += c));
	const exited = new Promise((r) => p.on("exit", (code) => r(code)));
	const send = (obj) => p.stdin.write((typeof obj === "string" ? obj : JSON.stringify(obj)) + "\n");
	const waitFor = async (pred, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const hit = got.find(pred); if (hit) return hit; await sleep(30); } return null; };
	return { p, got, send, waitFor, exited, err: () => err };
}
const byId = (id) => (l) => { try { return JSON.parse(l).id === id; } catch { return false; } };

try {
	// "quota-a" ends first so it's picked first; it then fails for quota.
	writeFileSync(ACCOUNTS, JSON.stringify([acct("quota-a", "Quota A", 10), acct("fine-b", "Fine B", 20), acct("broken-c", "Broken C", 30)]));
	// quota-a starts connected to T3 Code (the app's own provider), so the quota
	// stop has something to disconnect. Marks and settings start empty.
	writeFileSync(T3_SETTINGS, JSON.stringify({ providerInstances: { "zcodeAcct_quota-a": { driver: "acpRegistry", displayName: "ZCode · Quota A", enabled: true, environment: [{ name: "ZCODE_BIN", value: "zcode.cjs" }, { name: "ZCODE_HOME", value: path.join(dir, "quota-a", ".zcode") }], config: { source: "local", commandPath: "node", commandArgs: ["C:\\npm\\node_modules\\zcode-acp-server\\dist\\index.js"] } } }, favorites: [], providerModelPreferences: {} }, null, 2));
	writeFileSync(MARKS, "{}");

	/* 1. pick + pass-through + quota stop */
	const s1 = start();
	s1.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
	check("initialize passes through", !!(await s1.waitFor(byId(1))), s1.err());
	check("runs the account whose grant ends soonest", runs()[0]?.home.includes("quota-a"), JSON.stringify(runs()));
	s1.send({ jsonrpc: "2.0", id: 2, method: "echo/raw" });
	const raw = await s1.waitFor((l) => l.includes("x/raw"));
	check("bridge lines reach T3 byte for byte", raw === '{"jsonrpc":"2.0","method":"x/raw","params":{"keep":  "spacing"}}', raw);
	s1.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s-1", prompt: [] } });
	const stop = JSON.parse((await s1.waitFor(byId(3))) ?? "{}");
	check("a quota stop reaches T3 as an error", !!stop.error, JSON.stringify(stop));
	check("its text names the used-up account and the next one", /Quota A's ZCode quota is used up/.test(stop.error?.message) && /continue on Fine B/.test(stop.error?.message), stop.error?.message);
	check("the bridge's error data is kept", stop.error?.data?.providerCode === "1308");
	check("the switcher stops after a quota stop", (await Promise.race([s1.exited, sleep(5000).then(() => "running")])) !== "running");
	const pid1 = runs()[0]?.pid;
	await sleep(300);
	check("its bridge stops too", pid1 && !alive(pid1), String(pid1));
	const marks = JSON.parse(readFileSync(USED_UP, "utf8"));
	check("the account is marked used up for later chats", marks["quota-a"] > Date.now(), JSON.stringify(marks));
	const logLines = readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	check("the log records the pick and the switch", logLines.some((e) => e.event === "pick" && e.acct === "quota-a") && logLines.some((e) => e.event === "used-up" && e.acct === "quota-a" && e.next === "fine-b"), JSON.stringify(logLines));
	const t3 = JSON.parse(readFileSync(T3_SETTINGS, "utf8"));
	check("the used-up account is disconnected from T3 Code", !t3.providerInstances["zcodeAcct_quota-a"], JSON.stringify(Object.keys(t3.providerInstances ?? {})));
	const autoMarks = JSON.parse(readFileSync(MARKS, "utf8"));
	check("its automatic mark keeps the wait", autoMarks["quota-a"] > Date.now(), JSON.stringify(autoMarks));
	check("the log records the T3 disconnect", logLines.some((e) => e.event === "t3-out" && e.acct === "quota-a"), JSON.stringify(logLines));

	/* 2. the next chat runs on the next account; other errors pass through untouched */
	const s2 = start();
	s2.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
	await s2.waitFor(byId(1));
	check("the next chat runs on the next account", runs()[1]?.home.includes("fine-b"), JSON.stringify(runs()));
	s2.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s-1", prompt: [] } });
	const ok = JSON.parse((await s2.waitFor(byId(2))) ?? "{}");
	check("a normal prompt completes", ok.result?.stopReason === "end_turn", JSON.stringify(ok));
	check("its streamed update arrives", s2.got.some((l) => l.includes("agent_message_chunk")));
	/* closing stdin ends the bridge */
	const pid2 = runs()[1]?.pid;
	s2.p.stdin.end();
	await Promise.race([s2.exited, sleep(5000)]);
	await sleep(300);
	check("closing the chat ends the switcher and its bridge", s2.p.exitCode !== null && !alive(pid2), `exit ${s2.p.exitCode}, bridge alive ${alive(pid2)}`);

	/* 3. a non-quota error passes through unchanged and the switcher keeps running */
	writeFileSync(ACCOUNTS, JSON.stringify([acct("broken-c", "Broken C", 30)]));
	const s3 = start();
	s3.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
	await s3.waitFor(byId(1));
	s3.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: {} });
	const other = JSON.parse((await s3.waitFor(byId(2))) ?? "{}");
	check("other errors pass through unchanged", other.error?.message === "ZCode turn failed: model not found", JSON.stringify(other));
	await sleep(300);
	check("and the switcher keeps running", s3.p.exitCode === null);
	/* killed outright: the watcher ends the bridge */
	const pid3 = runs().at(-1)?.pid;
	if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(s3.p.pid), "/F"], { stdio: "ignore", windowsHide: true });
	else { try { s3.p.kill("SIGKILL"); } catch {} }
	let gone = false;
	for (let i = 0; i < 30 && !gone; i++) { await sleep(200); gone = !alive(pid3); }
	check("a killed switcher's bridge is ended by the watcher", gone, `bridge ${pid3} still alive`);

	/* 4. everything used up: the protocol is answered with the reason */
	writeFileSync(ACCOUNTS, JSON.stringify([acct("quota-a", "Quota A", 10)]));
	const before = runs().length;
	const s4 = start();
	s4.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
	const init = JSON.parse((await s4.waitFor(byId(1))) ?? "{}");
	check("all used up: initialize is still answered", init.result?.protocolVersion === 1, JSON.stringify(init));
	s4.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
	const refused = JSON.parse((await s4.waitFor(byId(2))) ?? "{}");
	check("all used up: a new session is refused with the reason and when one is back", /used up or unavailable/.test(refused.error?.message) && /first one back is Quota A/.test(refused.error?.message), refused.error?.message);
	check("all used up: no bridge is started", runs().length === before);
	writeFileSync(USED_UP, "{}"); // the account's used-up mark ends
	s4.send({ jsonrpc: "2.0", id: 3, method: "session/new", params: {} });
	const free = JSON.parse((await s4.waitFor(byId(3))) ?? "{}");
	check("once one is free again, the reply says so and names it", /free again.*continue on Quota A/.test(free.error?.message), free.error?.message);
	check("and the switcher exits, so the next try starts on that account", (await Promise.race([s4.exited, sleep(3000).then(() => "running")])) !== "running");

	/* 5. the wait ended: the next chat puts the account back into T3 Code */
	const before5 = runs().length;
	writeFileSync(MARKS, JSON.stringify({ "quota-a": Date.now() - 1000 })); // the automatic wait is over
	const s5 = start();
	s5.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
	const init5 = JSON.parse((await s5.waitFor(byId(1))) ?? "{}");
	check("after the wait, initialize is answered again", init5.result?.protocolVersion === 1, JSON.stringify(init5));
	const back = JSON.parse(readFileSync(T3_SETTINGS, "utf8")).providerInstances["zcodeAcct_quota-a"];
	check("the waited-out account is connected to T3 Code again", back?.enabled === true && back?.displayName === "ZCode · Quota A", JSON.stringify(back));
	check("its mark is dropped once it is back", JSON.parse(readFileSync(MARKS, "utf8"))["quota-a"] === undefined, readFileSync(MARKS, "utf8"));
	check("and the chat runs on it", runs().length > before5 && runs().at(-1)?.home.includes("quota-a"), JSON.stringify(runs()));
	s5.p.stdin.end();
	await Promise.race([s5.exited, sleep(5000)]);
} finally {
	await sleep(200);
	try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(failed ? `\n${failed} check(s) failed` : "\nAll auto-bridge checks passed.");
process.exit(failed ? 1 : 0);
