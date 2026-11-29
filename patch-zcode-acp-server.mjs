/**
 * patch-zcode-acp-server.mjs — patches zcode-acp-server dist files:
 *
 * 1. translators/projection-differ.js (context-meter):
 *    Stops the bridge's snapshot path from reporting the CLI's hardcoded 200K
 *    context-window seed at turn completion.
 *
 * 2. backend/resolve.js (runtime-builtin-table):
 *    Prefers the desktop's remote-synced runtime zcode-builtin.json (under
 *    ~/.zcode/v2/runtime/provider/<plat>/<appVersion>/endpoint-<hash>/zcode-builtin.json)
 *    when its numeric `revision` is higher than the static app-bundled copy.
 *    Without this, newly pushed models (e.g. GLM-5.4 in rev 48 vs bundled rev 44)
 *    are invisible to both ACP model discovery and the spawned CLI backend.
 *
 * Re-run after `npm update -g zcode-acp-server` (updates revert the patches).
 * Each patch aborts without touching its target if the anchor no longer matches.
 *
 * Usage: node patch-zcode-acp-server.mjs [path/to/zcode-acp-server/dist]
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BRIDGE } from "./hub/paths.mjs";

// Default: the bridge install hub/paths.mjs finds (global npm on Windows and
// macOS); an explicit argument still wins.
const distDir = process.argv[2] ?? path.dirname(BRIDGE);

function applyPatch({ name, target, marker, anchor, replacement, backupSuffix, effect }) {
	if (!existsSync(target)) {
		console.error(`PATCH ABORTED (${name}): file not found at ${target}`);
		process.exit(1);
	}
	const original = readFileSync(target, "utf8");
	if (original.includes(marker)) {
		console.log(`Already patched (${name}) — marker present. Skipping.`);
		return;
	}
	const occurrences = original.split(anchor).length - 1;
	if (occurrences !== 1) {
		console.error(
			`PATCH ABORTED (${name}): anchor matched ${occurrences} times (expected 1) in ${target}. Update this script.`,
		);
		process.exit(1);
	}
	const patched = original.replace(anchor, replacement);
	const backupPath = target + backupSuffix;
	copyFileSync(target, backupPath);
	const tmpPath = target + backupSuffix + ".tmp";
	writeFileSync(tmpPath, patched, "utf8");
	renameSync(tmpPath, target);
	console.log(`Patched OK (${name}):`);
	console.log("  file   : " + target);
	console.log("  backup : " + backupPath);
	console.log("  effect : " + effect);
}

applyPatch({
	name: "context-meter",
	target: distDir + "\\translators\\projection-differ.js",
	marker: "PATCH (context-meter)",
	backupSuffix: ".zcode-context.bak",
	effect: "turn-completion usage_update no longer carries the CLI's 200K seed",
	anchor: `        const used = curProj.contextUsed;
        if (typeof used === "number" && (this.lastUsage === null || used !== this.lastUsage)) {
            const size = curProj.contextWindow ?? 0;
            if (size > 0)
                events.push({ kind: "UsageDelta", used, size });
            this.lastUsage = used;
        }`,
	replacement: `        const used = curProj.contextUsed;
        if (typeof used === "number" && (this.lastUsage === null || used !== this.lastUsage)) {
            // PATCH (context-meter): occupancy only. The projection's contextWindow
            // is the CLI's hardcoded 200K seed for models without registry
            // metadata (verified live on 0.89.0: GLM-5.3-Flash reports 1000000 in
            // session.updated payload.contextWindow but seeds 200000 here), so
            // sending the seed overwrites the real window the event path
            // delivered and the client's meter flips to "used / 200k" at every
            // turn completion. Emit size 0: the dispatcher attaches its
            // config-resolved window, and size 0 keeps the client's current one.
            events.push({ kind: "UsageDelta", used, size: 0 });
            this.lastUsage = used;
        }`,
});

applyPatch({
	name: "runtime-builtin-table",
	target: distDir + "\\backend\\resolve.js",
	marker: "PATCH (runtime-builtin-table)",
	backupSuffix: ".zcode-builtin-table.bak",
	effect: "prefers newer synced runtime zcode-builtin.json over stale bundled copy",
	anchor: `    const personal = zcodePersonalProviderPath();
    // A missing personal table is valid: the backend reads it as an empty layer.
    // Both paths must still be explicit to keep the builtin revision path stable.
    const env = {
        [BUILTIN_PROVIDER_ENV]: found,
        [PERSONAL_PROVIDER_ENV]: personal,
    };
    if (!process.env[APP_VERSION_ENV]?.trim()) {
        const appVersion = readDesktopAppVersion(dir);
        if (appVersion)
            env[APP_VERSION_ENV] = appVersion;
    }
    return env;`,
	replacement: `    const personal = zcodePersonalProviderPath();
    const resolvedAppVersion = process.env[APP_VERSION_ENV]?.trim() || readDesktopAppVersion(dir);
    // PATCH (runtime-builtin-table): ZCode Desktop syncs remote provider-table
    // updates (e.g. new models like GLM-5.4 in rev 48) into
    // ~/.zcode/v2/runtime/provider/<plat>/<appVersion>/endpoint-*/zcode-builtin.json,
    // while the installer's bundled copy stays at an older revision (e.g. rev 44).
    // Pick the highest-revision valid table for this appVersion so both the
    // bridge's model catalog and the spawned CLI backend share the same table
    // and identical basedOnZCodeBuiltinRevision path hash.
    let bestBuiltin = found;
    if (resolvedAppVersion) {
        const readRev = (p) => {
            try {
                const rev = JSON.parse(readFileSync(p, "utf8"))?.revision;
                return typeof rev === "number" && Number.isFinite(rev) ? rev : -1;
            }
            catch {
                return -1;
            }
        };
        let bestRev = readRev(found);
        // Multi-account: an extra account runs with ZCODE_HOME on its own tree,
        // which the desktop never syncs — also scan the main ~/.zcode runtime.
        const runtimeRoots = [...new Set([
            path.join(path.dirname(personal), "runtime", "provider"),
            path.join(os.homedir(), ".zcode", "v2", "runtime", "provider"),
        ])];
        for (const runtimeRoot of runtimeRoots) {
            try {
                if (!existsSync(runtimeRoot))
                    continue;
                for (const plat of readdirSync(runtimeRoot)) {
                    const verDir = path.join(runtimeRoot, plat, resolvedAppVersion);
                    if (!existsSync(verDir))
                        continue;
                    for (const ep of readdirSync(verDir)) {
                        const cand = path.join(verDir, ep, PROVIDER_CONFIG_NAME);
                        if (!existsSync(cand))
                            continue;
                        const rev = readRev(cand);
                        if (rev > bestRev) {
                            bestRev = rev;
                            bestBuiltin = cand;
                        }
                    }
                }
            }
            catch {
                // Unreadable runtime dir — keep the best table found so far.
            }
        }
    }
    // A missing personal table is valid: the backend reads it as an empty layer.
    // Both paths must still be explicit to keep the builtin revision path stable.
    const env = {
        [BUILTIN_PROVIDER_ENV]: bestBuiltin,
        [PERSONAL_PROVIDER_ENV]: personal,
    };
    if (!process.env[APP_VERSION_ENV]?.trim() && resolvedAppVersion) {
        env[APP_VERSION_ENV] = resolvedAppVersion;
    }
    return env;`,
});

applyPatch({
	name: "multi-plan-balance",
	target: distDir + "\\quota\\startplan.js",
	marker: "PATCH (multi-plan-balance)",
	backupSuffix: ".zcode-multi-plan.bak",
	effect: "balance windows (and the model entitlement verdict) cover every active plan, not only the first",
	anchor: `    const windows = balances
        .filter((b) => {
        const matchesPlan = asString(b.user_plan_id) === asString(startPlan.user_plan_id) ||
            asString(b.plan_id) === planId;
        const total = asFiniteNumber(b.total_units);
        return matchesPlan && total !== null && total > 0;
    })
        .map((b) => {`,
	replacement: `    // PATCH (multi-plan-balance): an account can hold several active plans at
    // once (observed 2026-11-27: "ZCode Start Plan" with GLM-5.4 + Flash, plus
    // the promotional "ZCODE WEEKEND BUILD" with Flash only). Keeping only the
    // first plan's balances dropped GLM-5.4 from the entitlement verdict and
    // from the model list. Keep balances of EVERY active plan; the label names
    // the plan each balance belongs to.
    const activePlans = plans.filter((p) => asString(p.status)?.toLowerCase() === "active");
    const planOf = (b) => activePlans.find((p) => (asString(b.user_plan_id) !== null && asString(b.user_plan_id) === asString(p.user_plan_id)) ||
        asString(b.plan_id) === asString(p.plan_id));
    const windows = balances
        .filter((b) => {
        const total = asFiniteNumber(b.total_units);
        return planOf(b) !== undefined && total !== null && total > 0;
    })
        .map((b) => {
        const owner = planOf(b);
        const planName = asString(owner.name) ?? asString(owner.plan_id) ?? "ZCODE plan";
        const planId = asString(owner.plan_id) ?? "";`,
});

console.log("Restart any running bridge clients (editors) so they spawn a patched bridge.");
