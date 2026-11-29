/**
 * auto-bridge.mjs: the "ZCode · Auto" provider. T3 Code starts this instead of
 * the ZCode bridge, one process per chat. It picks the account (auto-pick.mjs:
 * the window's "Use first" order, minus accounts marked used up), starts the
 * real bridge on that account (ZCODE_HOME) and passes every message through
 * unchanged, in both directions.
 *
 * One exception: when the reply to a `session/prompt` is an error the bridge's
 * own classifier calls a quota stop, the switcher marks the account used up
 * (used-up.mjs, until the gateway's reset time when it gives one), replaces
 * the error text with a plain sentence naming the next account, sends it, and
 * exits. T3 Code restarts the chat's connection on the next message, and the
 * new switcher picks the next account.
 *
 * When no account can take work, it answers the protocol itself: `initialize`
 * normally, every other request with an error saying when the first account
 * comes back.
 *
 * Every pick and switch is one JSON line in ~/.zcode-accounts/auto-switch.log.
 * Balances are cached for CACHE_MS in ~/.zcode-accounts/auto-balances.json so
 * a burst of new chats probes Z.AI once.
 *
 * Clean-up: when T3 closes stdin or this process ends, the bridge's whole
 * process tree is ended (taskkill /T). A small watcher also ends it if this
 * process is killed outright, so no bridge outlives its chat.
 *
 * Test hooks (never set in normal use):
 *   ZCA_AUTO_BRIDGE=<script>   run this instead of the real bridge
 *   ZCA_AUTO_ACCOUNTS=<file>   read accounts from this JSON instead of probing
 *   ZCA_AUTO_LOG, ZCA_AUTO_CACHE, ZCA_USED_UP_FILE   other file paths
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ACCOUNTS_ROOT, BRIDGE, probeAccounts, readHistory } from "./accounts.mjs";
import { accountName, pickAccount } from "./auto-pick.mjs";
import { readLabels } from "./labels.mjs";
import { loadQuotaClassifier } from "./quota-error.mjs";
import { markUsedUp, readUsedUp } from "./used-up.mjs";

const BRIDGE_SCRIPT = process.env.ZCA_AUTO_BRIDGE || BRIDGE;
const LOG_FILE = process.env.ZCA_AUTO_LOG || path.join(ACCOUNTS_ROOT, "auto-switch.log");
const CACHE_FILE = process.env.ZCA_AUTO_CACHE || path.join(ACCOUNTS_ROOT, "auto-balances.json");
const CACHE_MS = 60_000;

function log(event) {
	try {
		mkdirSync(path.dirname(LOG_FILE), { recursive: true });
		appendFileSync(LOG_FILE, JSON.stringify({ t: Date.now(), pid: process.pid, ...event }) + "\n");
	} catch {}
}

/** Accounts with balances: the test file, else a cache younger than CACHE_MS, else a fresh probe (then cached). */
async function loadAccounts(now) {
	if (process.env.ZCA_AUTO_ACCOUNTS) return JSON.parse(readFileSync(process.env.ZCA_AUTO_ACCOUNTS, "utf8"));
	try {
		const cached = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
		if (Array.isArray(cached.accounts) && now - cached.at < CACHE_MS && now >= cached.at) return cached.accounts;
	} catch {}
	const accounts = await probeAccounts();
	try {
		const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ at: now, accounts }));
		renameSync(tmp, CACHE_FILE);
	} catch {}
	return accounts;
}

const fmtTime = (ms) => {
	const d = new Date(ms);
	const sameDay = d.toDateString() === new Date().toDateString();
	return d.toLocaleString([], sameDay ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};
const backText = (choice) => (choice.comesBackAt ? ` The first one back is ${choice.comesBackName}, around ${fmtTime(choice.comesBackAt)}.` : "");

/** Calls `onLine(text)` for every complete line read from `stream`. */
function lines(stream, onLine, onEnd) {
	let buf = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk) => {
		buf += chunk;
		let i;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			onLine(line);
		}
	});
	stream.on("end", () => {
		if (buf) onLine(buf);
		onEnd?.();
	});
}
const parse = (line) => {
	try {
		return JSON.parse(line);
	} catch {
		return null;
	}
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

/** No account can take work: answer the protocol so T3 Code shows the reason, then wait for stdin to close. */
function serveNoAccount(choice) {
	const text = `Every ZCode account is used up or unavailable right now.${backText(choice)}`;
	lines(process.stdin, (line) => {
		const msg = parse(line);
		if (!msg || msg.id === undefined || !msg.method) return;
		if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {}, authMethods: [] } });
		send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: text } });
	}, () => process.exit(0));
}

/** End a process and everything it started (Windows: taskkill /T /F). */
function killTree(pid) {
	if (!pid) return;
	if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
	else try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

/** A detached watcher that ends the bridge's tree if this process dies without cleaning up. */
function watchForOrphan(childPid) {
	const script = `const [p,c]=process.argv.slice(1).map(Number);const alive=(x)=>{try{process.kill(x,0);return true}catch{return false}};const t=setInterval(()=>{if(!alive(c)){clearInterval(t);return}if(!alive(p)){clearInterval(t);if(process.platform==="win32")require("child_process").spawnSync("taskkill",["/PID",String(c),"/T","/F"],{windowsHide:true,stdio:"ignore"});else try{process.kill(c,"SIGKILL")}catch{}}},2000);`;
	try {
		spawn(process.execPath, ["-e", script, String(process.pid), String(childPid)], { detached: true, stdio: "ignore", windowsHide: true }).unref();
	} catch {}
}

async function main() {
	const now = Date.now();
	const labels = readLabels();
	const [accounts, isQuota] = await Promise.all([loadAccounts(now), loadQuotaClassifier(path.dirname(BRIDGE_SCRIPT))]);
	const { history } = readHistory(now);
	const choice = pickAccount({ accounts, history, usedUp: readUsedUp(now), labels, now });
	if (!choice.pick) {
		log({ event: "none", comesBackAt: choice.comesBackAt });
		return serveNoAccount(choice);
	}
	const account = choice.pick;
	const name = accountName(account, labels);
	log({ event: "pick", acct: account.key, name });

	const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
		env: { ...process.env, ZCODE_HOME: account.tree },
		stdio: ["pipe", "pipe", "inherit"],
		windowsHide: true,
	});
	watchForOrphan(child.pid);
	let ending = false;
	const end = (code) => {
		if (ending) return;
		ending = true;
		killTree(child.pid);
		process.exit(code);
	};
	// "close", not "exit": the bridge's last lines are read before the switcher ends.
	child.on("close", (code) => end(code ?? 0));
	child.stdin.on("error", () => {}); // the bridge already gone: its "close" ends us
	process.stdout.on("error", () => end(0)); // T3 Code already gone
	child.on("error", (e) => {
		log({ event: "bridge-error", acct: account.key, message: String(e?.message ?? e) });
		end(1);
	});

	const prompts = new Set(); // ids of session/prompt requests still waiting for a reply
	lines(process.stdin, (line) => {
		const msg = parse(line);
		if (msg?.method === "session/prompt" && msg.id !== undefined) prompts.add(msg.id);
		child.stdin.write(line + "\n");
	}, () => {
		child.stdin.end();
		setTimeout(() => end(0), 3000).unref();
	});

	lines(child.stdout, (line) => {
		const msg = parse(line);
		if (!msg || msg.method || msg.id === undefined || !prompts.has(msg.id)) return void process.stdout.write(line + "\n");
		prompts.delete(msg.id);
		const quota = msg.error ? isQuota(msg.error) : undefined;
		if (!quota) return void process.stdout.write(line + "\n");

		// This account is used up: remember it, say where the chat goes next, and stop.
		const until = markUsedUp(account.key, quota.resetAt);
		const after = pickAccount({ accounts, history, usedUp: readUsedUp(), labels });
		const nextText = after.pick
			? `Send your message again to continue on ${accountName(after.pick, labels)}.`
			: `Every other account is used up too.${backText(after)}`;
		log({ event: "used-up", acct: account.key, name, until, next: after.pick?.key ?? null });
		msg.error.message = `${name}'s ZCode quota is used up (back around ${fmtTime(until)}). ${nextText}`;
		process.stdout.write(JSON.stringify(msg) + "\n", () => end(0));
	});

	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => end(0));
}

main().catch((e) => {
	log({ event: "fatal", message: String(e?.stack ?? e) });
	process.stderr.write(`ZCode Auto failed to start: ${e?.message ?? e}\n`);
	process.exit(1);
});
