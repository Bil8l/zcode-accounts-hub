/**
 * auto-pick.mjs: which account a new "ZCode · Auto" chat runs on. The same
 * rule and the same "expire unused" forecast as the window's "Use first" order
 * and its "Next up" tag (static/rank.js, static/forecast.js), so the switcher
 * picks what the window shows. Plain data in, no files, no network: tested by
 * tools/test-auto-pick.mjs.
 *
 * pickAccount({ accounts, history, usedUp, labels, now })
 *   accounts: probeAccounts() output.
 *   history:  readHistory().history (may be {}).
 *   usedUp:   { "<key>": ms epoch } accounts the gateway refused for quota, and
 *             until when (used-up.mjs). Skipped until then.
 *   labels:   nicknames ({ "<key>": "name" }), for names and the tie-break.
 * Returns { pick, next, comesBackAt, comesBackName }:
 *   pick:        the account to run, or null when none can take work.
 *   next:        the one after it (for "continue on <next>" wording), or null.
 *   comesBackAt: with no pick, the earliest moment one should be usable again
 *                (a used-up mark ending, or a daily refill), else null.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const STATIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "static");
// The browser scripts set globalThis.zcaRank / zcaForecast; load them once into this process.
if (!globalThis.zcaRank) vm.runInThisContext(readFileSync(path.join(STATIC, "rank.js"), "utf8"), { filename: "rank.js" });
if (!globalThis.zcaForecast) vm.runInThisContext(readFileSync(path.join(STATIC, "forecast.js"), "utf8"), { filename: "forecast.js" });
const { useKey, compareUse } = globalThis.zcaRank;
const { forecast } = globalThis.zcaForecast;

/** Display name: nickname, else the Z.AI name, else the folder key (as the window shows it). */
export const accountName = (a, labels = {}) => labels[a.key] || a.user?.name || a.key;

/** Tokens of the account's grants that would expire unused at the current pace (the window's expiringTokens). */
function atRisk(a, history, now) {
	if (!a.ok || a.duplicateOf) return 0;
	let sum = 0;
	for (const b of a.balances ?? []) {
		const f = forecast(history[`${a.key}|${b.id}`], b, now);
		if (f?.atRisk) sum += f.leftAtEnd;
	}
	return sum;
}

export function pickAccount({ accounts, history = {}, usedUp = {}, labels = {}, now = Date.now() }) {
	const ranked = accounts
		.map((a) => {
			const key = useKey(a, atRisk(a, history, now), now);
			if ((usedUp[a.key] ?? 0) > now) key.usable = false;
			return { a, key, name: accountName(a, labels) };
		})
		.sort((x, y) => compareUse(x.key, y.key) || x.name.localeCompare(y.name) || x.a.key.localeCompare(y.a.key));
	const usable = ranked.filter((r) => r.key.usable);
	if (usable.length) return { pick: usable[0].a, next: usable[1]?.a ?? null, comesBackAt: null, comesBackName: null };

	// Nothing usable: when is the first one back? A used-up mark ending, or a daily refill of a signed-in account.
	let comesBackAt = null;
	let comesBackName = null;
	const consider = (t, r) => {
		if (Number.isFinite(t) && t > now && (comesBackAt === null || t < comesBackAt)) {
			comesBackAt = t;
			comesBackName = r.name;
		}
	};
	for (const r of ranked) {
		if (!r.a.ok || r.a.duplicateOf) continue;
		const until = usedUp[r.a.key];
		if (until > now) {
			consider(until, r);
			continue;
		}
		for (const b of r.a.balances ?? []) if (b.period === "daily") consider(b.periodEnd * 1000, r);
	}
	return { pick: null, next: null, comesBackAt, comesBackName };
}
