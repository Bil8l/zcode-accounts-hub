/**
 * setup-account.mjs: prepares an extra ZCode account tree so the bridge can
 * run it with ZCODE_HOME=<tree> exactly like the main account.
 *
 * Usage: node setup-account.mjs <account folder>
 *   e.g. node setup-account.mjs C:\Users\Workstation\.zcode-accounts\acct2
 *   (the tree is <account folder>\.zcode, what `zcode login` writes with
 *    ZCODE_DATA_BASE_DIR=<account folder>)
 *
 * Idempotent. Never writes to the main ~/.zcode tree. What it does:
 *  1. Shares the main tree's agents, skills, MCP config and CLI agents/plugins
 *     via directory links (junctions on Windows, symlinks on macOS), so
 *     subagents and skills are identical on every account and never drift.
 *     Junctions need no admin rights on Windows.
 *  2. Copies small settings files once (CLI config, agent enablement, AGENTS.md).
 *  3. Copies telemetry-state.json: the Start Plan balance endpoint requires a
 *     device id, and every account really runs on this same machine, so the
 *     main install's id is the truthful value.
 *  4. Adds the 1M context-window rules to the account's provider_config.json
 *     (the bridge reads them for the context meter).
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const accountDir = process.argv[2];
if (!accountDir) {
	console.error("usage: node setup-account.mjs <account folder>");
	process.exit(2);
}
const MAIN = path.join(os.homedir(), ".zcode");
const TREE = path.join(path.resolve(accountDir), ".zcode");
// Windows paths compare case-insensitively; macOS keeps the case as given.
const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
if (norm(TREE) === norm(MAIN)) {
	console.error("refusing: that is the main ZCode tree");
	process.exit(2);
}
if (!existsSync(path.join(TREE, "v2", "credentials.json"))) {
	console.error(`not logged in yet: ${path.join(TREE, "v2", "credentials.json")} missing. Run the login first.`);
	process.exit(1);
}

const SHARED_DIRS = ["agents", "skills", "mcp", path.join("cli", "agents"), path.join("cli", "plugins")];
const COPIED_FILES = ["AGENTS.md", path.join("cli", "config.json"), path.join("v2", "agents-state.json"), path.join("v2", "telemetry-state.json")];
/** Models ZCode lists with a 1M window (ZCode Start Plan panel), per account plan provider. */
const CONTEXT_RULES = [
	["account:zai-start-plan", "GLM-5.4"],
	["account:zai-start-plan", "GLM-5.3-Flash"],
	["account:zai-individual-coding-plan", "GLM-5.4"],
	["account:zai-individual-coding-plan", "GLM-5.3-Flash"],
];
const CONTEXT_WINDOW = 1_000_000;

const exists = (p) => {
	try {
		lstatSync(p);
		return true;
	} catch {
		return false;
	}
};

for (const rel of SHARED_DIRS) {
	const src = path.join(MAIN, rel);
	const dst = path.join(TREE, rel);
	if (!existsSync(src)) {
		console.log(`skip share  ${rel} (not in main tree)`);
		continue;
	}
	if (exists(dst)) {
		console.log(`kept        ${rel} (already present)`);
		continue;
	}
	mkdirSync(path.dirname(dst), { recursive: true });
	symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
	console.log(`shared      ${rel} -> main`);
}

for (const rel of COPIED_FILES) {
	const src = path.join(MAIN, rel);
	const dst = path.join(TREE, rel);
	if (!existsSync(src)) {
		console.log(`skip copy   ${rel} (not in main tree)`);
		continue;
	}
	if (existsSync(dst)) {
		console.log(`kept        ${rel} (already present)`);
		continue;
	}
	mkdirSync(path.dirname(dst), { recursive: true });
	copyFileSync(src, dst);
	console.log(`copied      ${rel}`);
}

const cfgPath = path.join(TREE, "v2", "provider_config.json");
const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : { schemaVersion: 1, config: {} };
cfg.config ??= {};
cfg.config.modelConfigRules ??= {};
const rules = (cfg.config.modelConfigRules.providerModelRules ??= []);
let changed = 0;
for (const [providerId, modelId] of CONTEXT_RULES) {
	let rule = rules.find((r) => r?.providerId === providerId && r?.modelId === modelId);
	if (!rule) {
		rule = { providerId, modelId, config: { enabled: true, properties: {} } };
		rules.push(rule);
	}
	rule.config ??= {};
	rule.config.properties ??= {};
	if (rule.config.properties.contextWindow !== CONTEXT_WINDOW) {
		rule.config.properties.contextWindow = CONTEXT_WINDOW;
		changed++;
	}
}
if (changed) {
	const tmp = cfgPath + ".tmp";
	writeFileSync(tmp, JSON.stringify(cfg, null, 2), "utf8");
	JSON.parse(readFileSync(tmp, "utf8"));
	renameSync(tmp, cfgPath);
}
console.log(`context     ${changed} rule(s) set to ${CONTEXT_WINDOW}`);
console.log(`ready       ZCODE_HOME=${TREE}`);
