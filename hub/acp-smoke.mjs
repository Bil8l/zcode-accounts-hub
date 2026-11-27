/**
 * acp-smoke.mjs — minimal ACP client: start an agent, open a chat, optionally
 * pick a model, send one prompt, print the reply. Used to prove an account
 * (or the hub) can run a real turn without going through T3 Code.
 *
 * Usage:
 *   node acp-smoke.mjs [--model "<value>"] [--prompt "text"] [--list] -- <agent command...>
 *   e.g. node acp-smoke.mjs --list -- node C:\...\zcode-acp-server\dist\index.js
 * Env (ZCODE_HOME, ZCODE_BIN, ...) is passed through to the agent.
 */
import { spawn } from "node:child_process";
import readline from "node:readline";

const args = process.argv.slice(2);
const sep = args.indexOf("--");
const opts = args.slice(0, sep < 0 ? args.length : sep);
const cmd = sep < 0 ? [] : args.slice(sep + 1);
const flag = (name) => {
	const i = opts.indexOf(name);
	return i >= 0 ? opts[i + 1] : undefined;
};
if (!cmd.length) {
	console.error("usage: node acp-smoke.mjs [--model v] [--prompt t] [--list] -- <agent command...>");
	process.exit(2);
}

const agent = spawn(cmd[0], cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: process.env });
agent.stderr.on("data", () => {}); // bridge logs are noisy; keep stdout clean
let nextId = 1;
const pending = new Map();
let replyText = "";
const send = (method, params) =>
	new Promise((resolve, reject) => {
		const id = nextId++;
		pending.set(id, { resolve, reject, method });
		agent.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
	});

readline.createInterface({ input: agent.stdout }).on("line", (line) => {
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (msg.id !== undefined && pending.has(msg.id) && !msg.method) {
		const p = pending.get(msg.id);
		pending.delete(msg.id);
		msg.error ? p.reject(Object.assign(new Error(`${p.method}: ${msg.error.message}`), { data: msg.error })) : p.resolve(msg.result);
		return;
	}
	if (msg.method === "session/update") {
		const u = msg.params?.update;
		if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") replyText += u.content.text;
		return;
	}
	if (msg.method && msg.id !== undefined) {
		// Agent→client request: auto-allow permissions, refuse anything else.
		if (msg.method === "session/request_permission") {
			const opt = msg.params?.options?.find((o) => o.kind?.startsWith("allow")) ?? msg.params?.options?.[0];
			agent.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: opt?.optionId } } }) + "\n");
		} else {
			agent.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported by smoke client" } }) + "\n");
		}
	}
});

const done = (code) => {
	agent.stdin.end();
	setTimeout(() => process.exit(code), 500);
};
try {
	const init = await send("initialize", {
		protocolVersion: 1,
		clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		clientInfo: { name: "acp-smoke", version: "1" },
	});
	console.log("agent:", init.agentInfo?.name, init.agentInfo?.version);
	const s = await send("session/new", { cwd: process.cwd(), mcpServers: [] });
	console.log("session:", s.sessionId);
	const modelOpt = (s.configOptions ?? []).find((o) => o.id === "model");
	console.log("current model:", modelOpt?.currentValue);
	if (opts.includes("--list")) {
		for (const o of modelOpt?.options ?? []) console.log("  model option:", o.value, "|", o.name);
	}
	const model = flag("--model");
	if (model) {
		await send("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: model });
		console.log("model set:", model);
	}
	const promptText = flag("--prompt");
	if (promptText) {
		const r = await send("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: promptText }] });
		console.log("stop reason:", r.stopReason);
		console.log("reply:", JSON.stringify(replyText.trim().slice(0, 300)));
	}
	done(0);
} catch (e) {
	console.error("FAILED:", e.message, e.data ? JSON.stringify(e.data).slice(0, 400) : "");
	done(1);
}
