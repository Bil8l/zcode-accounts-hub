/**
 * test-rank.mjs: quick assertions for hub/static/rank.js (which account to use
 * next). Plain Node, no framework, no npm installs.
 *
 * Run: node hub/tools/test-rank.mjs   (prints one line per check, exits 0
 * when all pass, 1 otherwise).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const HERE = path.dirname(fileURLToPath(import.meta.url));
vm.runInThisContext(readFileSync(path.join(HERE, "..", "static", "rank.js"), "utf8"), { filename: "rank.js" });
const { useKey, compareUse, nextUp } = globalThis.zcaRank;

let failed = 0;
function check(name, fn) {
	try {
		fn();
		console.log("ok  -", name);
	} catch (e) {
		failed++;
		console.error("FAIL -", name, "->", e.message);
	}
}
const assert = (cond, msg) => {
	if (!cond) throw new Error(msg);
};

const NOW = 1_700_000_000_000;
const H = 3_600_000;
const sec = (ms) => Math.floor(ms / 1000);
const grant = (remaining, endsInH, total = 300e6) => ({ period: "one_time", remaining, total, expiresAt: sec(NOW + endsInH * H) });
const daily = (remaining, total = 5e6) => ({ period: "daily", remaining, total, periodEnd: sec(NOW + 7 * H), expiresAt: sec(NOW + 7 * H) });
const acct = (name, balances, extra = {}) => ({ name, ok: true, balances, ...extra });
/** Names in use order (ties by name, as the app breaks them). */
const order = (list, risk = {}) =>
	list
		.map((a) => [a, useKey(a, risk[a.name] ?? 0, NOW)])
		.sort((x, y) => compareUse(x[1], y[1]) || x[0].name.localeCompare(y[0].name))
		.map(([a]) => a.name);
const next = (list, risk = {}) => nextUp(list.map((a) => [a, useKey(a, risk[a.name] ?? 0, NOW)]))?.name ?? null;

check("a grant that ends sooner goes first, even with fewer tokens at risk", () => {
	const soon = acct("soon", [grant(100e6, 30)]);
	const later = acct("later", [grant(250e6, 62)]);
	const got = order([later, soon], { soon: 20e6, later: 150e6 });
	assert(got[0] === "soon", JSON.stringify(got));
});

check("with no usage history (nothing at risk known) the end date still decides", () => {
	const got = order([acct("late", [grant(250e6, 90)]), acct("early", [grant(10e6, 5)])]);
	assert(got[0] === "early", JSON.stringify(got));
});

check("an account's earliest grant with tokens left sets its place; a used-up grant doesn't", () => {
	const mixed = acct("mixed", [grant(0, 2), grant(200e6, 80)]);
	const other = acct("other", [grant(200e6, 40)]);
	const got = order([mixed, other]);
	assert(got[0] === "other", JSON.stringify(got));
});

check("same end: more tokens at risk first, then more % left", () => {
	const a = acct("a", [grant(100e6, 40)]);
	const b = acct("b", [grant(200e6, 40)]);
	assert(order([b, a], { a: 50e6, b: 10e6 })[0] === "a", "at risk breaks the tie");
	assert(order([a, b])[0] === "b", "then % left");
});

check("accounts with only daily plans come after any grant, ranked by % left", () => {
	const got = order([acct("daily-full", [daily(5e6)]), acct("daily-low", [daily(1e6)]), acct("grant", [grant(10e6, 200)])]);
	assert(JSON.stringify(got) === JSON.stringify(["grant", "daily-full", "daily-low"]), JSON.stringify(got));
});

check("a grant whose end has passed counts as no end", () => {
	const got = order([acct("stale", [grant(100e6, -1)]), acct("live", [grant(10e6, 100)])]);
	assert(got[0] === "live", JSON.stringify(got));
});

check("accounts that can't take work never become next up and sort after usable ones", () => {
	const list = [
		acct("signed-out", [grant(300e6, 1)], { ok: false, error: "signed_out" }),
		acct("dup", [grant(300e6, 1)], { duplicateOf: "x" }),
		acct("used-up", [grant(0, 1), daily(0)]),
		acct("no-plan", []),
		acct("fine", [daily(1e6)]),
	];
	assert(next(list) === "fine", next(list));
	assert(order(list)[0] === "fine", JSON.stringify(order(list)));
	assert(next(list.slice(0, 4)) === null, "nothing usable -> null");
});

check("a balance with no readable count doesn't break the order", () => {
	const broken = acct("broken", [grant(undefined, 40), grant(100e6, 40)]);
	const fine = acct("fine", [grant(200e6, 40)]);
	const k = useKey(broken, 0, NOW);
	assert(Number.isFinite(k.frac), `frac ${k.frac}`);
	assert(Number.isFinite(compareUse(k, useKey(fine, 0, NOW))), "comparator returns a number");
});

console.log(failed ? `\n${failed} check(s) failed` : "\nAll rank checks passed.");
process.exit(failed ? 1 : 0);
