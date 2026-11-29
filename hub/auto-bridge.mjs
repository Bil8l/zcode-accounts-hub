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
 * A used-up account also leaves T3 Code for the wait: the switcher disconnects
 * its own provider (disconnect only: the account's folder and sign-in stay,
 * so nothing ever needs a new sign-in) and notes the wait in
 * ~/.zcode-accounts/auto-disconnect.json. It goes back in on its own when the
 * wait ends: this switcher checks at every chat start and when an account
 * comes back, the app's refresh loop checks in between (auto-disconnect.mjs).
 * A Connect or Disconnect pressed in the app clears the note, so it wins.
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
 *   ZCA_T3_SETTINGS, ZCA_AUTO_DISCONNECT_FILE   other T3 settings / auto-disconnect marks
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ACCOUNTS_ROOT, BRIDGE, probeAccounts, readHistory, ZCODE_BIN } from "./accounts.mjs";
import { accountName, pickAccount } from "./auto-pick.mjs";
import { markAutoDisconnected, sweepAutoDisconnect } from "./auto-disconnect.mjs";
import { readLabels } from "./labels.mjs";
import { nodeCommand } from "./paths.mjs";
import { loadQuotaClassifier } from "./quota-error.mjs";
import { disconnectAccount, t3Status } from "./t3-connect.mjs";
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
	// Don't keep a failed read (offline, Z.AI down) for a minute: only cache when some account answered.
	if (!accounts.some((a) => a.ok)) return accounts;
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

/**
 * No account can take work: answer the protocol so T3 Code shows the reason.
 * Each later request checks again; once an account is free (a used-up mark
 * ended, a refill), the reply says so and the switcher exits, so T3 Code's
 * next try starts a fresh switcher on that account.
 */
function serveNoAccount(choice, repick) {
	lines(process.stdin, async (line) => {
		const msg = parse(line);
		if (!msg || msg.id === undefined || !msg.method) return;
		if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {}, authMethods: [] } });
		const now = await repick().catch(() => choice);
		if (now.pick) {
			log({ event: "free-again", acct: now.pick.key });
			return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `A ZCode account is free again. Send your message again to continue on ${now.name}.` } }) + "\n", () => process.exit(0));
		}
		send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `Every ZCode account is used up or unavailable right now.${backText(now)}` } });
	}, () => process.exit(0));
}

/** End a process and everything it started (Windows: taskkill /T /F). */
function killTree(pid) {
	if (!pid) return;
	if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
	else try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

/**
 * A detached watcher that ends the bridge's tree if this process dies without
 * cleaning up. A normal end kills the watcher first, so it never acts on a
 * pid that has since been reused.
 */
function watchForOrphan(childPid) {
	const script = `const [p,c]=process.argv.slice(1).map(Number);const alive=(x)=>{try{process.kill(x,0);return true}catch{return false}};const t=setInterval(()=>{if(!alive(c)){clearInterval(t);return}if(!alive(p)){clearInterval(t);if(process.platform==="win32")require("child_process").spawnSync("taskkill",["/PID",String(c),"/T","/F"],{windowsHide:true,stdio:"ignore"});else try{process.kill(c,"SIGKILL")}catch{}}},2000);`;
	try {
		const w = spawn(process.execPath, ["-e", script, String(process.pid), String(childPid)], { detached: true, stdio: "ignore", windowsHide: true });
		w.unref();
		return w.pid;
	} catch {
		return null;
	}
}

/** The connect values the sweep reconnects with: the real bridge, this node. */
const reconnectInfo = () => ({ bridge: BRIDGE, zcodeBin: ZCODE_BIN, executable: nodeCommand() });

async function main() {
	const now = Date.now();
	const labels = readLabels();
	const [accounts, isQuota] = await Promise.all([loadAccounts(now), loadQuotaClassifier(path.dirname(BRIDGE_SCRIPT))]);
	const { history } = readHistory(now);
	// Accounts whose wait ended go back into T3 Code before this chat starts
	// (best effort: a lost race waits for the next sweep).
	try {
		sweepAutoDisconnect({ accounts, labels, info: reconnectInfo(), log });
	} catch {}
	const choice = pickAccount({ accounts, history, usedUp: readUsedUp(now), labels, now });
	if (!choice.pick) {
		log({ event: "none", comesBackAt: choice.comesBackAt });
		// Re-check with fresh balances (cached CACHE_MS) and fresh used-up marks.
		const repick = async () => {
			const t = Date.now();
			const fresh = await loadAccounts(t);
			const again = pickAccount({ accounts: fresh, history, usedUp: readUsedUp(t), labels, now: t });
			// An account that just came back goes straight back into T3 Code.
			try {
				sweepAutoDisconnect({ accounts: fresh, labels, info: reconnectInfo(), log });
			} catch {}
			return { ...again, name: again.pick ? accountName(again.pick, labels) : null };
		};
		return serveNoAccount(choice, repick);
	}
	const account = choice.pick;
	const name = accountName(account, labels);
	log({ event: "pick", acct: account.key, name });

	const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
		env: { ...process.env, ZCODE_HOME: account.tree },
		stdio: ["pipe", "pipe", "inherit"],
		windowsHide: true,
	});
	const watcher = watchForOrphan(child.pid);
	let ending = false;
	let bridgeExited = false;
	child.on("exit", () => (bridgeExited = true));
	const end = (code) => {
		if (ending) return;
		ending = true;
		if (watcher) try { process.kill(watcher); } catch {}
		// Once the bridge has exited its pid may be reused: only end a tree that is still ours.
		if (!bridgeExited) killTree(child.pid);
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
		// A failed write (the file busy with another chat) still forwards the message; only later chats lose the mark.
		let until;
		try {
			until = markUsedUp(account.key, quota.resetAt);
		} catch {
			until = Number.isFinite(quota.resetAt) && quota.resetAt > Date.now() ? quota.resetAt : Date.now() + 60 * 60_000;
		}
		// Also take the account's own provider out of T3 Code for the wait, but
		// only when it was in: what was never connected has nothing to come back
		// to. The mark is written first, so a sweep finishes a disconnect whose
		// write lost its race (auto-disconnect.mjs). Disconnect only: the
		// account's folder and sign-in stay, so nothing ever needs a new sign-in.
		try {
			if (t3Status([account])[account.key]?.connected) {
				markAutoDisconnected(account.key, until);
				const changed = disconnectAccount(account);
				log({ event: "t3-out", acct: account.key, name, until, changed });
			}
		} catch (e) {
			log({ event: "t3-out-failed", acct: account.key, message: String(e?.message ?? e) });
		}
		const after = pickAccount({ accounts, history, usedUp: { ...readUsedUp(), [account.key]: until }, labels });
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
