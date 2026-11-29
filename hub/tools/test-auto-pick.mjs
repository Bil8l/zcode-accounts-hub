/**
 * test-auto-pick.mjs: which account a new "ZCode · Auto" chat runs on
 * (hub/auto-pick.mjs) and the quota-error check (hub/quota-error.mjs, with the
 * installed bridge's own classifier when it is there). Plain Node, no files.
 *
 * Run: node hub/tools/test-auto-pick.mjs   (exit 0 when all pass)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pickAccount } from "../auto-pick.mjs";
import { fallbackClassify, loadQuotaClassifier } from "../quota-error.mjs";

let failed = 0;
const check = (name, cond, extra = "") => {
	if (cond) console.log("ok  -", name);
	else {
		failed++;
		console.log("FAIL -", name, extra);
	}
};

const NOW = 1_700_000_000_000;
const H = 3_600_000;
const sec = (ms) => Math.floor(ms / 1000);
const grant = (id, remaining, endsInH) => ({ id, period: "one_time", remaining, total: 300e6, expiresAt: sec(NOW + endsInH * H), periodEnd: sec(NOW + endsInH * H) });
const daily = (id, remaining, refillInH = 7) => ({ id, period: "daily", remaining, total: 5e6, expiresAt: sec(NOW + refillInH * H), periodEnd: sec(NOW + refillInH * H) });
const acct = (key, name, balances, extra = {}) => ({ key, ok: true, user: { id: `u-${key}`, name }, balances, ...extra });

const lev = acct("lev", "Lev", [grant("g1", 240e6, 62)]);
const stock = acct("stock", "Stock", [grant("g2", 230e6, 55)]);
const mira = acct("mira", "Mira", [daily("d1", 1e6)]);

{
	const r = pickAccount({ accounts: [lev, mira, stock], now: NOW });
	check("picks the account whose grant ends soonest", r.pick?.key === "stock", r.pick?.key);
	check("names the one after it", r.next?.key === "lev", r.next?.key);
}
{
	const r = pickAccount({ accounts: [lev, mira, stock], usedUp: { stock: NOW + H }, now: NOW });
	check("skips an account marked used up", r.pick?.key === "lev", r.pick?.key);
	const later = pickAccount({ accounts: [lev, mira, stock], usedUp: { stock: NOW - 1 }, now: NOW });
	check("a used-up mark that has ended no longer counts", later.pick?.key === "stock", later.pick?.key);
}
{
	// Same end time: the grant with more tokens that would expire unused at its pace goes first (the window's tie-break).
	const a = acct("a", "Alpha", [grant("ga", 200e6, 40)]);
	const b = acct("b", "Beta", [grant("gb", 200e6, 40)]);
	const flat = (frac) => Array.from({ length: 19 }, (_, i) => [NOW - (18 - i) * 600_000, frac]); // 3 h, no use: all at risk
	const burning = Array.from({ length: 19 }, (_, i) => [NOW - (18 - i) * 600_000, (200e6 + (18 - i) * 600_000 / H * 6e6) / 300e6]); // 6M/h: uses it all
	const r = pickAccount({ accounts: [a, b], history: { "a|ga": burning, "b|gb": flat(200e6 / 300e6) }, now: NOW });
	check("same end: more tokens at risk (from the usage history) first", r.pick?.key === "b", r.pick?.key);
}
{
	const used = acct("used", "Used", [grant("gu", 0, 10), daily("du", 0, 3)]);
	const out = acct("out", "Out", [], { ok: false, error: "signed_out" });
	const dup = acct("dup", "Dup", [grant("gd", 100e6, 5)], { duplicateOf: "lev" });
	const r = pickAccount({ accounts: [used, out, dup, lev], usedUp: { lev: NOW + 5 * H }, now: NOW });
	check("nothing usable: no pick", r.pick === null);
	check("nothing usable: the first back is the earliest refill or used-up mark", r.comesBackAt === NOW + 3 * H && r.comesBackName === "Used", JSON.stringify(r));
	const none = pickAccount({ accounts: [out], now: NOW });
	check("nothing usable and nothing coming back: no time given", none.pick === null && none.comesBackAt === null);
}
{
	const r = pickAccount({ accounts: [lev, stock], labels: { lev: "Zed" }, now: NOW });
	check("nicknames don't change the order when end times differ", r.pick?.key === "stock");
}

/* ---------- quota errors ---------- */
const quotaErr = { code: -32603, message: "ZCode turn failed: usage limit reached", data: { type: "zcode_turn_failed", reason: "rate_limited", statusCode: 429, providerCode: "1308", retryable: false } };
const otherErr = { code: -32603, message: "ZCode turn failed: model not found", data: { type: "zcode_turn_failed", reason: "invalid_request", statusCode: 400, providerCode: "1211", retryable: false } };
check("fallback: a quota code is a quota stop", !!fallbackClassify(quotaErr));
check("fallback: a quota code in brackets in the message counts", !!fallbackClassify({ code: -32603, message: "ZCode turn failed: [1310] limit" }));
check("fallback: other errors are not", !fallbackClassify(otherErr) && !fallbackClassify({ code: -32601, message: "Method not found" }));

const npmGlobalRoot = () => {
	try {
		const root = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], { encoding: "utf8", windowsHide: true }).trim();
		if (root && fs.existsSync(root)) return root;
	} catch {}
	return path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules");
};
const DIST = path.join(npmGlobalRoot(), "zcode-acp-server", "dist");
const real = await loadQuotaClassifier(DIST);
check("the installed bridge's classifier is used when present", real !== fallbackClassify || !fs.existsSync(DIST), "fell back (bridge not installed?)");
check("installed classifier: a quota stop", !!real(quotaErr));
check("installed classifier: not a quota stop", !real(otherErr));
const missing = await loadQuotaClassifier(path.join(os.tmpdir(), "no-such-bridge"));
check("no bridge installed: the fallback is used", missing === fallbackClassify);

console.log(failed ? `\n${failed} check(s) failed` : "\nAll auto-pick checks passed.");
process.exit(failed ? 1 : 0);
