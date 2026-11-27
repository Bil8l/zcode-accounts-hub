/**
 * trace-proxy.mjs — transparent ACP pass-through that logs every message.
 *
 * Purpose: observe exactly what T3 Code sends to the ZCode bridge (session
 * creation, model switching, load/resume after restart) before building the
 * multi-account hub on top of it. Behaviour is identical to the plain bridge.
 *
 * T3 provider config:
 *   command: node
 *   args:    <this file>  --bridge  C:\...\zcode-acp-server\dist\index.js
 *   env:     ZCODE_BIN = C:\Program Files\ZCode\resources\glm\zcode.cjs
 * (the bridge path in args keeps T3's zcode subagent detection working)
 *
 * Log: %APPDATA%\t3code-zcode-patch\hub\logs\trace-<pid>.ndjson
 * Only protocol frames ever go to stdout.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const bridgeIdx = argv.indexOf("--bridge");
const bridge = bridgeIdx >= 0 ? argv[bridgeIdx + 1] : undefined;
if (!bridge) {
	process.stderr.write("trace-proxy: missing --bridge <path to zcode-acp-server dist/index.js>\n");
	process.exit(2);
}

const logDir = path.join(here, "logs");
mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, `trace-${process.pid}.ndjson`);
const MAX_TEXT = 4000; // keep logs readable: long payloads are truncated
const log = (dir, line) => {
	const text = line.length > MAX_TEXT ? line.slice(0, MAX_TEXT) + `…[+${line.length - MAX_TEXT}]` : line;
	try {
		appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), dir, frame: text }) + "\n");
	} catch {
		/* logging must never break the proxy */
	}
};
log("meta", JSON.stringify({ start: true, pid: process.pid, ppid: process.ppid, cwd: process.cwd(), bridge }));

const env = { ...process.env };
delete env.ZCODE_ACP_REMOTE; // never expose a child on the remote hub
const child = spawn(process.execPath, [bridge], { env, stdio: ["pipe", "pipe", "inherit"] });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
	log("t3->bridge", line);
	child.stdin.write(line + "\n");
});
readline.createInterface({ input: child.stdout }).on("line", (line) => {
	log("bridge->t3", line);
	process.stdout.write(line + "\n");
});

process.stdin.on("close", () => {
	log("meta", '{"stdin":"closed"}');
	child.stdin.end();
});
child.on("exit", (code, signal) => {
	log("meta", JSON.stringify({ childExit: code, signal }));
	process.exit(code ?? 0);
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => child.kill(sig));
