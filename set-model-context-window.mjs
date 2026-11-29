/**
 * set-model-context-window.mjs — records the real context window for a model
 * rule in the ZCode desktop's provider_config.json so zcode-acp-server's
 * `modelContextWindow()` resolves it (config-first) on EVERY usage_update.
 *
 * Why: the bridge builds its context meter from (1) config limit.context,
 * (2) the backend event's contextWindow, and finally the CLI projection's
 * contextWindow — which is a hardcoded 200K seed for account-ladder models
 * whose registry pushes model ids without metadata. At every turn completion
 * the projection-differ path reports that seed, so a client's meter flips to
 * e.g. "272k / 200k" even though the backend event path reported the real
 * 1,000,000 window moments earlier (verified live on zcode-acp-server 0.89.0).
 * This script writes the truth into the config the bridge already prefers.
 *
 * The edit is live-read by the bridge on every usage_update — no restart needed.
 *
 * Usage: node set-model-context-window.mjs [modelId] [providerId] [window]
 *   defaults: GLM-5.3-Flash  account:zai-start-plan  1000000
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const [modelId = "GLM-5.3-Flash", providerId = "account:zai-start-plan", windowArg] = process.argv.slice(2);
const contextWindow = Number(windowArg ?? 1000000);
const configPath = path.join(os.homedir(), ".zcode", "v2", "provider_config.json");

if (!existsSync(configPath)) {
	console.error("PATCH ABORTED: " + configPath + " not found");
	process.exit(1);
}
const original = readFileSync(configPath, "utf8");
const config = JSON.parse(original);
const rules = config?.config?.modelConfigRules?.providerModelRules;
if (!Array.isArray(rules)) {
	console.error("PATCH ABORTED: providerModelRules not found in " + configPath);
	process.exit(1);
}
const rule = rules.find((r) => r?.modelId === modelId && r?.providerId === providerId);
if (!rule) {
	console.error(`PATCH ABORTED: no providerModelRule for ${providerId}\\${modelId}`);
	process.exit(1);
}
rule.config = rule.config ?? {};
rule.config.properties = rule.config.properties ?? {};
if (rule.config.properties.contextWindow === contextWindow) {
	console.log(`Already set: ${providerId}\\${modelId} contextWindow=${contextWindow}. Nothing to do.`);
	process.exit(0);
}
rule.config.properties.contextWindow = contextWindow;

const backupPath = configPath + ".zcode-context.bak";
copyFileSync(configPath, backupPath);
const tmpPath = configPath + ".zcode-context.tmp";
writeFileSync(tmpPath, JSON.stringify(config, null, "\t"), "utf8");
// validate before swapping
JSON.parse(readFileSync(tmpPath, "utf8"));
renameSync(tmpPath, configPath);
console.log(`OK: ${providerId}\\${modelId} contextWindow=${contextWindow}`);
console.log("   backup: " + backupPath);
console.log("   bridge reads this live — the next usage_update already carries it.");
