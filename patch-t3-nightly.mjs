/**
 * patch-t3-nightly.mjs — adds first-class subagent support for zcode-acp-server
 * to an installed T3 Code Nightly.
 *
 * What it does
 *   T3 Code's shared ACP adapter only renders an agent's NATIVE subagent tool
 *   calls (ZCode's `Agent` tool) as first-class subagents when the provider has
 *   a per-agent `extractSubagentUpdate` flavor hook. Built-in flavors exist for
 *   claude-acp, Devin, Copilot, xAI, Antigravity, fx, Kiro — none for ZCode.
 *   This script injects a minimal ZCode flavor into the compiled
 *   `apps/server/dist/runtimeLayer-*.mjs` chunk inside server.asar:
 *
 *     1. function extractZcodeSubagentUpdate(tool)  — ZCode Agent tool → subagent row
 *     2. const isZcode = ...                        — registry agent "zcode-acp" or a
 *                                                     local command named/pointing at
 *                                                     zcode-acp(-server)
 *     3. ...isZcode ? { extractSubagentUpdate: ... } : {}   — wired into the flavor
 *
 *   Background agents (run_in_background) are deliberately NOT lifted: their
 *   tool call completes while the child keeps running, and without session
 *   events the row would stay "running" and hold the turn open. They keep the
 *   current generic tool card.
 *
 * Safety
 *   - Backs up server.asar to server.asar.zcode-subagent.bak before patching.
 *   - Idempotent: exits cleanly if the marker is already present.
 *   - Anchors are matched exactly once; any drift (new nightly changing the
 *     code) aborts without touching the original.
 *   - Rebuilds the asar header + per-file SHA256 integrity entries correctly.
 *   - Re-run this script after every T3 Code update (updates overwrite the asar).
 *
 * Usage:
 *   node patch-t3-nightly.mjs                 — full patch (close T3 Code first)
 *   node patch-t3-nightly.mjs --finalize      — complete a run whose final swap
 *                                               failed because T3 Code was open
 *   node patch-t3-nightly.mjs --wait          — poll-friendly finalize for the
 *                                               scheduled-task waiter: retries
 *                                               silently while T3 Code runs,
 *                                               self-deletes the task when done
 */
import { appendFileSync, copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

const DEFAULT_ASAR = "C:\\Users\\Workstation\\AppData\\Local\\Programs\\t3code\\resources\\server.asar";
const finalizeOnly = process.argv[2] === "--finalize";
const waitMode = process.argv[2] === "--wait";
const asarPath = (finalizeOnly || waitMode ? process.argv[3] : process.argv[2]) ?? DEFAULT_ASAR;
const MARKER = "extractZcodeSubagentUpdate";
const TMP_SUFFIX = ".zcode-subagent.tmp";

const FN_INSERT = `function extractZcodeSubagentUpdate(tool) {
	if (tool.data.name !== "Agent" && tool.data.name !== "Task") return;
	const raw = tool.data.rawInput;
	if (!raw || typeof raw !== "object" || typeof raw.prompt !== "string") return;
	if (raw.run_in_background === true) return;
	return {
		nativeTaskId: tool.toolCallId,
		childSessionId: null,
		prompt: raw.prompt,
		title: typeof raw.description === "string" && raw.description.length > 0 ? raw.description : null,
		model: typeof raw.model === "string" ? raw.model : null,
		status: tool.status === "failed" ? "failed" : tool.status === "completed" ? "completed" : "running",
		result: null
	};
}
`;
const ISCLAUDE_ANCHOR =
	'\tconst isClaude = registryAgentId === "claude-acp" || options.settings.source === "local" && /^claude-agent-acp(\\.exe|\\.cmd)?$/i.test(options.settings.commandPath.split(/[\\\\/]/).pop() ?? "");';
const ISZCODE_INSERT =
	'\tconst isZcode = registryAgentId === "zcode-acp" || options.settings.source === "local" && (/^zcode(-acp(-server)?)?(\\.exe|\\.cmd)?$/i.test(options.settings.commandPath.split(/[\\\\/]/).pop() ?? "") || options.settings.commandArgs.some((arg) => /zcode-acp-server/i.test(arg)));';
const CLAUDE_SPREAD_ANCHOR =
	'\t\t...isClaude ? {\n\t\t\tfollowAgentWorkState: true,\n\t\t\textractSubagentUpdate: extractClaudeSubagentUpdate,\n\t\t\tisProvisionalSubagentTool: isClaudeProvisionalSubagentTool,\n\t\t\textractSubagentSessionEvent: extractClaudeSubagentSessionEvent\n\t\t} : {},';
const ZCODE_SPREAD_INSERT = '\t\t...isZcode ? {\n\t\t\textractSubagentUpdate: extractZcodeSubagentUpdate\n\t\t} : {},';
const FN_DEF_ANCHOR = "function extractClaudeSubagentUpdate(tool) {";

function die(message) {
	console.error("PATCH ABORTED: " + message);
	console.error("server.asar was left untouched.");
	process.exit(1);
}

function parseAsar(buf) {
	const headerPickleSize = buf.readUInt32LE(4);
	const jsonLen = buf.readUInt32LE(12);
	const index = JSON.parse(buf.slice(16, 16 + jsonLen).toString("utf8"));
	return { index, baseOffset: 8 + headerPickleSize };
}

// Walk in original key order so the rebuilt archive keeps a stable layout.
function* walk(node, path = []) {
	if (node.files) {
		for (const name of Object.keys(node.files)) yield* walk(node.files[name], [...path, name]);
	} else {
		yield { path: path.join("/"), node };
	}
}

function fileIntegrity(content) {
	const blockSize = 4194304;
	const blocks = [];
	for (let i = 0; i < content.length; i += blockSize) {
		blocks.push(createHash("sha256").update(content.subarray(i, i + blockSize)).digest("hex"));
	}
	return { algorithm: "SHA256", hash: createHash("sha256").update(content).digest("hex"), blockSize, blocks };
}

function countOccurrences(haystack, needle) {
	let count = 0, pos = 0;
	while ((pos = haystack.indexOf(needle, pos)) !== -1) { count++; pos += needle.length; }
	return count;
}

// --- load -------------------------------------------------------------------
if (!existsSync(asarPath)) die("server.asar not found at " + asarPath);
const tmpPath = asarPath + TMP_SUFFIX;
const backupPath = asarPath + ".zcode-subagent.bak";

// --- scheduled-task waiter support --------------------------------------------
// The waiter task runs the script with --wait every minute (hidden): silent
// while T3 Code holds the asar open; swaps the moment it closes. Guards against
// swapping stale content over a T3 Code update, and self-deletes the task on
// every terminal outcome.
const TASK_NAME = "T3ZcodeSubagentFinalize";
const waitLogPath = import.meta.dirname + "\\finalize-log.txt";
function waitLog(message) {
	try { appendFileSync(waitLogPath, new Date().toISOString() + "  " + message + "\n"); } catch {}
}
function selfDeleteTask() {
	try { execSync(`schtasks /delete /tn "${TASK_NAME}" /f`, { stdio: "ignore" }); } catch {}
}
/** (Re)register the hidden waiter task so closing T3 Code applies a staged patch. */
function ensureWaiterTask() {
	try {
		execSync(
			`schtasks /create /tn "${TASK_NAME}" /tr "wscript.exe \\"${import.meta.dirname}\\\\run-finalize.vbs\\"" /sc minute /mo 1 /f`,
			{ stdio: "ignore" },
		);
		return true;
	} catch {
		return false;
	}
}

function swapIn() {
	// Verify the prepared archive is valid and carries the patch before swapping:
	// any runtimeLayer chunk that carries the acpRegistry flavor code must carry
	// the patch marker, and its recomputed integrity must match.
	const prepared = readFileSync(tmpPath);
	const reparsed = parseAsar(prepared);
	const totalSize = prepared.length;
	let verified = false;
	for (const entry of walk(reparsed.index)) {
		const node = entry.node;
		if (node.files !== undefined || node.unpacked || node.link !== undefined) continue;
		const start = reparsed.baseOffset + Number(node.offset);
		if (start + node.size > totalSize) die("prepared archive verification failed: entry out of bounds (" + entry.path + ")");
		if (/^apps\/server\/dist\/runtimeLayer-.*\.mjs$/.test(entry.path)) {
			const content = prepared.subarray(start, start + node.size);
			if (!content.toString("utf8").includes("extractClaudeSubagentUpdate")) continue;
			if (!content.toString("utf8").includes(MARKER)) {
				die("prepared archive verification failed: " + entry.path + " has no patch marker");
			}
			if (createHash("sha256").update(content).digest("hex") !== node.integrity.hash) {
				die("prepared archive verification failed: integrity hash mismatch");
			}
			verified = true;
		}
	}
	if (!verified) die("prepared archive verification failed: runtimeLayer chunk not found");
	try {
		copyFileSync(asarPath, backupPath);
	} catch (error) {
		die("could not back up the original (" + error.code + "). Close T3 Code fully and retry.");
	}
	try {
		renameSync(tmpPath, asarPath);
	} catch (error) {
		if (error.code === "EPERM") {
			console.error("");
			console.error("The final swap failed with EPERM — T3 Code is running and holds server.asar open.");
			const registered = ensureWaiterTask();
			if (registered) {
				console.error("Registered scheduled task \"" + TASK_NAME + "\": it will apply the staged patch automatically");
				console.error("the next time T3 Code is fully closed (retries every minute, hidden). Log: " + waitLogPath);
			} else {
				console.error("1. Fully quit T3 Code (check the system tray too).");
				console.error("2. Run:  node \"" + new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1") + "\" --finalize");
			}
			console.error("The prepared archive was kept at: " + tmpPath);
			process.exit(2);
		}
		throw error;
	}
	console.log("Patched OK:");
	console.log("  backup   : " + backupPath);
	console.log("  detection: registry agent 'zcode-acp', local command named zcode-acp*, or args referencing zcode-acp-server");
	console.log("Start T3 Code so the server loads the patched asar. Re-run this script after every T3 Code update.");
}

if (finalizeOnly) {
	if (!existsSync(tmpPath)) die("no prepared archive found at " + tmpPath + " — run the script without --finalize first");
	swapIn();
	process.exit(0);
}

if (waitMode) {
	if (!existsSync(tmpPath)) {
		const matchesOriginal = existsSync(backupPath) && statSync(asarPath).size === statSync(backupPath).size;
		waitLog(matchesOriginal
			? "no prepared archive and server.asar still matches the original — run the full patcher again."
			: "no prepared archive; server.asar no longer matches the original backup (already patched or updated).");
		selfDeleteTask();
		process.exit(0);
	}
	// Guard: only swap while the installed asar is still the pristine original
	// the prepared archive was built from (cheap size check; a rebuild changes it).
	if (existsSync(backupPath) && statSync(asarPath).size !== statSync(backupPath).size) {
		waitLog("T3 Code was updated since staging — stale prepared archive discarded; run the full patcher again.");
		try { unlinkSync(tmpPath); } catch {}
		selfDeleteTask();
		process.exit(0);
	}
	if (!existsSync(backupPath)) {
		try { copyFileSync(asarPath, backupPath); } catch (error) {
			waitLog("could not back up the original: " + error.code); // retry on next poll
			process.exit(0);
		}
	}
	try {
		renameSync(tmpPath, asarPath);
	} catch (error) {
		if (error.code === "EPERM") process.exit(0); // T3 Code still running — retry on next poll
		waitLog("rename failed: " + error.code);
		process.exit(0);
	}
	waitLog("PATCH APPLIED — server.asar now carries the zcode subagent flavor. Start T3 Code.");
	selfDeleteTask();
	process.exit(0);
}

const original = readFileSync(asarPath);
const { index, baseOffset } = parseAsar(original);

// --- locate the runtimeLayer chunk that carries the acpRegistry flavors ------
let target = null, targetContent = null;
for (const entry of walk(index)) {
	if (!/^apps\/server\/dist\/runtimeLayer-.*\.mjs$/.test(entry.path)) continue;
	if (entry.node.files !== undefined || entry.node.offset === undefined) continue;
	const start = baseOffset + Number(entry.node.offset);
	const content = entry.node.unpacked
		? readFileSync(join(asarPath.replace(/\.asar$/, "") + ".asar.unpacked", entry.path))
		: original.subarray(start, start + entry.node.size);
	if (content.includes("extractClaudeSubagentUpdate")) {
		target = { ...entry, content: Buffer.from(content) };
		break;
	}
}
if (!target) die("runtimeLayer-*.mjs chunk with the acpRegistry flavor code was not found.");
let code = target.content.toString("utf8");

// --- idempotency -------------------------------------------------------------
if (code.includes(MARKER)) {
	console.log("Already patched — " + MARKER + " is present. Nothing to do.");
	if (existsSync(tmpPath)) {
		try { unlinkSync(tmpPath); console.log("Removed a stale prepared archive."); } catch {}
	}
	process.exit(0);
}

// --- apply anchored edits (each must appear exactly once) --------------------
const edits = [
	{ name: "isZcode detection", anchor: ISCLAUDE_ANCHOR, replacement: ISCLAUDE_ANCHOR + "\n" + ISZCODE_INSERT },
	{ name: "zcode flavor spread", anchor: CLAUDE_SPREAD_ANCHOR, replacement: CLAUDE_SPREAD_ANCHOR + "\n" + ZCODE_SPREAD_INSERT },
	{ name: "extractZcodeSubagentUpdate definition", anchor: FN_DEF_ANCHOR, replacement: FN_INSERT + FN_DEF_ANCHOR },
];
for (const edit of edits) {
	const occurrences = countOccurrences(code, edit.anchor);
	if (occurrences !== 1) {
		die(
			`anchor "${edit.name}" matched ${occurrences} times (expected 1). ` +
			"The installed build likely changed upstream — update this script's anchors.",
		);
	}
	code = code.replace(edit.anchor, edit.replacement);
}

// --- rebuild the asar ---------------------------------------------------------
const patchedContent = Buffer.from(code, "utf8");
target.node.size = patchedContent.length;
target.node.integrity = fileIntegrity(patchedContent);

let runningOffset = 0;
const chunks = [];
for (const entry of walk(index)) {
	const node = entry.node;
	if (node.files !== undefined) continue;
	if (node.unpacked || node.link !== undefined) {
		node.offset = "0";
		continue;
	}
	const isTarget = entry.path === target.path;
	const content = isTarget ? patchedContent : original.subarray(baseOffset + Number(node.offset), baseOffset + Number(node.offset) + node.size);
	node.offset = String(runningOffset);
	chunks.push(content);
	runningOffset += content.length;
}

const json = Buffer.from(JSON.stringify(index), "utf8");
const innerPayloadSize = Math.ceil((4 + json.length) / 4) * 4;
const outerPayloadSize = 4 + innerPayloadSize;
const header = Buffer.alloc(12 + innerPayloadSize);
header.writeUInt32LE(4, 0);
header.writeUInt32LE(outerPayloadSize, 4);
header.writeUInt32LE(innerPayloadSize, 8);
header.writeUInt32LE(json.length, 12);
json.copy(header, 16);

const fdArray = [header, ...chunks];
const totalSize = header.length + runningOffset;
console.log(`Rebuilding ${asarPath} (${totalSize} bytes, ${chunks.length} file entries)...`);
writeFileSync(tmpPath, Buffer.concat(fdArray, totalSize));

// --- verify the prepared archive, then swap in --------------------------------
const written = readFileSync(tmpPath);
const reparsed = parseAsar(written);
for (const entry of walk(reparsed.index)) {
	const node = entry.node;
	if (node.files !== undefined || node.unpacked || node.link !== undefined) continue;
	const start = reparsed.baseOffset + Number(node.offset);
	if (start + node.size > totalSize) die("post-write verification failed: entry out of bounds (" + entry.path + ")");
	if (entry.path === target.path) {
		const check = written.subarray(start, start + node.size);
		if (!check.toString("utf8").includes(MARKER)) die("post-write verification failed: patch marker missing");
		if (createHash("sha256").update(check).digest("hex") !== node.integrity.hash) {
			die("post-write verification failed: integrity hash mismatch");
		}
	}
}
console.log("Prepared archive verified (index, bounds, patch marker, integrity).");

console.log("  chunk    : " + target.path);
swapIn();
