/**
 * test-forecast.mjs: quick assertions for hub/static/forecast.js. Plain Node,
 * no framework, no npm installs.
 *
 * Run: node hub/tools/test-forecast.mjs   (prints one line per check, exits 0
 * when all pass, 1 otherwise).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const HERE = path.dirname(fileURLToPath(import.meta.url));
vm.runInThisContext(readFileSync(path.join(HERE, "..", "static", "forecast.js"), "utf8"), { filename: "forecast.js" });
const { forecast } = globalThis.zcaForecast;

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
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const NOW = 1_700_000_000_000;
const H = 3_600_000;
const sec = (ms) => Math.floor(ms / 1000);
/** Samples every 10 min over the last `hours` hours; fraction(0 = oldest, 1 = now). */
function series(hours, fraction) {
	const pts = [];
	for (let i = hours * 6; i >= 0; i--) pts.push([NOW - i * 600_000, fraction((hours * 6 - i) / (hours * 6))]);
	return pts;
}
const dailyBalance = (remaining, total, resetInHours = 5) => ({ period: "daily", periodEnd: sec(NOW + resetInHours * H), expiresAt: sec(NOW + resetInHours * H), total, remaining });
const grant = (remaining, total, endsInHours) => ({ period: "one_time", expiresAt: endsInHours == null ? null : sec(NOW + endsInHours * H), total, remaining });
/** A one-time grant's history: a straight decline at `perHour` tokens/h over the last 3 h, ending at `remaining`. */
const grantSeries = (remaining, total, perHour) => series(3, (k) => (remaining + perHour * 3 * (1 - k)) / total);

check("forecast is exposed as globalThis.zcaForecast.forecast", () => {
	assert(typeof forecast === "function", "zcaForecast.forecast missing");
});

check("too little data -> null (fewer than 3 samples)", () => {
	assert(forecast([[NOW - 2 * H, 0.5], [NOW - H, 0.4]], dailyBalance(0.4e6, 1e6), NOW) === null, "expected null for 2 samples");
});

check("too little data -> null (samples span under 20 minutes)", () => {
	const pts = [[NOW - 10 * 60_000, 0.5], [NOW - 5 * 60_000, 0.45], [NOW, 0.4]];
	assert(forecast(pts, dailyBalance(0.4e6, 1e6), NOW) === null, "expected null for a 10-minute span");
});

/* ---------- daily plans: a forecast, never a warning ---------- */

check("daily, flat history -> no burn, lasts until the refill", () => {
	const pts = series(3, () => 0.5 + Math.sin(NOW / 600_000) * 0.001);
	const r = forecast(pts, dailyBalance(1.5e6, 3e6), NOW);
	assert(r != null, "expected a result for flat data");
	assert(r.oneTime === false, "oneTime should be false");
	assert(r.ratePerHour === 0 && r.runsOutAt === null && r.beforeReset === false, JSON.stringify(r));
	assert(r.endsAt === sec(NOW + 5 * H) * 1000, `endsAt was ${r.endsAt}`);
});

check("daily, fast burn -> runsOutAt before the refill, and no expiry fields", () => {
	// 50% -> 10% over the last 3 hours; refill (periodEnd) is 5 h away.
	const r = forecast(series(3, (k) => 0.5 - 0.4 * k), dailyBalance(0.3e6, 3e6), NOW);
	assert(r != null, "expected a result");
	assert(r.beforeReset === true, "beforeReset should be true");
	assert(r.runsOutAt > NOW && r.runsOutAt < r.endsAt, `runsOutAt ${r.runsOutAt} not before the refill`);
	assert(near(r.ratePerHour, 0.4e6, 0.05e6), `ratePerHour was ${r.ratePerHour}, expected ~400000 tokens/h`);
	assert(r.atRisk === undefined && r.leftAtEnd === undefined, "daily plans must not carry expiry fields");
});

check("daily, burn under 0.5%/h counts as none", () => {
	const r = forecast(series(3, (k) => 0.5 - 0.009 * k), dailyBalance(1.48e6, 3e6), NOW); // 0.3%/h
	assert(r.ratePerHour === 0 && r.runsOutAt === null, JSON.stringify(r));
});

check("a refill jump inside the window is handled (only post-jump samples count)", () => {
	// Gentle decline 0.90 -> 0.85 over the first 2 h, refill jump to 0.95 an
	// hour ago, then a steep decline to 0.85 now. The forecast must use the
	// steep post-jump pace (~0.10/h), not the gentle pre-jump one (~0.025/h).
	const built = [];
	for (let i = 18; i >= 0; i--) {
		const t = NOW - i * 600_000;
		const minsAgo = i * 10;
		const f = minsAgo > 60 ? 0.9 - ((180 - minsAgo) / 120) * 0.05 : 0.95 - ((60 - minsAgo) / 60) * 0.1;
		built.push([t, f]);
	}
	const r = forecast(built, dailyBalance(0.85e6, 1e6, 12), NOW); // refill 12 h away, runsOutAt about 8.5 h
	assert(r != null, "expected a result");
	assert(r.ratePerHour > 0.08e6, `ratePerHour was ${r.ratePerHour}, expected the post-jump ~100000 tokens/h`);
	assert(r.beforeReset === true, "beforeReset should be true");
	assert(r.runsOutAt > NOW + 7 * H && r.runsOutAt < NOW + 10 * H, `runsOutAt ${r.runsOutAt} not consistent with the post-jump pace`);
});

check("rising use -> null (no measurable decline to forecast)", () => {
	assert(forecast(series(3, (k) => 0.5 + 0.2 * k), dailyBalance(1.4e6, 3e6), NOW) === null, "expected null for rising data");
});

check("an empty daily balance -> empty, no runsOutAt", () => {
	const r = forecast(series(3, (k) => 0.3 - 0.3 * k), dailyBalance(0, 5e6), NOW);
	assert(r != null && r.empty === true && r.runsOutAt === null, JSON.stringify(r));
});

/* ---------- one-time grants: warn when tokens would expire unused ---------- */

check("grant behind pace -> at risk, with what is left at the end and the pace needed", () => {
	// 240M left of 300M, 62 h to go, burning 1.5M/h: 240 - 93 = 147M left at the end.
	const r = forecast(grantSeries(240e6, 300e6, 1.5e6), grant(240e6, 300e6, 62), NOW);
	assert(r != null && r.oneTime === true, JSON.stringify(r));
	assert(r.atRisk === true, "atRisk should be true");
	assert(near(r.ratePerHour, 1.5e6, 0.01e6), `ratePerHour was ${r.ratePerHour}`);
	assert(near(r.leftAtEnd, 147e6, 1e6), `leftAtEnd was ${r.leftAtEnd}, expected ~147M`);
	assert(near(r.needPerHour, 240e6 / 62, 0.01e6), `needPerHour was ${r.needPerHour}, expected ~3.87M/h`);
	assert(r.beforeReset === false, "should not run out before the end");
});

check("grant under 0.5%/h still counts its burn (a slow pace is the problem)", () => {
	const r = forecast(grantSeries(240e6, 300e6, 0.6e6), grant(240e6, 300e6, 62), NOW); // 0.2%/h
	assert(near(r.ratePerHour, 0.6e6, 0.01e6), `ratePerHour was ${r.ratePerHour}`);
	assert(near(r.leftAtEnd, 240e6 - 0.6e6 * 62, 1e6), `leftAtEnd was ${r.leftAtEnd}`);
});

check("grant with no use yet -> the whole balance is at risk", () => {
	const r = forecast(grantSeries(299.95e6, 300e6, 0), grant(299.95e6, 300e6, 62), NOW);
	assert(r.atRisk === true, "atRisk should be true");
	assert(r.ratePerHour === 0 && r.runsOutAt === null, JSON.stringify(r));
	assert(near(r.leftAtEnd, 299.95e6, 1), `leftAtEnd was ${r.leftAtEnd}`);
});

check("grant on pace or faster -> no warning, all used before the end", () => {
	// 250M left, 5M/h: empty in 50 h, the grant ends in 62 h.
	const r = forecast(grantSeries(250e6, 300e6, 5e6), grant(250e6, 300e6, 62), NOW);
	assert(r.atRisk === false, "atRisk should be false");
	assert(r.leftAtEnd === 0, `leftAtEnd was ${r.leftAtEnd}`);
	assert(r.beforeReset === true, "should be used up before the end");
	assert(near(r.runsOutAt, NOW + 50 * H, 0.2 * H), `runsOutAt ${(r.runsOutAt - NOW) / H} h from now, expected ~50`);
});

check("grant nearly on pace (under 1% left at the end) -> no warning", () => {
	// 240M left, needs 3.871M/h; at 3.85M/h about 1.3M (0.4%) would be left.
	const r = forecast(grantSeries(240e6, 300e6, 3.85e6), grant(240e6, 300e6, 62), NOW);
	assert(r.leftAtEnd > 0 && r.leftAtEnd < 3e6, `leftAtEnd was ${r.leftAtEnd}`);
	assert(r.atRisk === false, "atRisk should be false");
});

check("a used-up grant -> empty, nothing at risk", () => {
	const r = forecast(grantSeries(0, 300e6, 2e6), grant(0, 300e6, 10), NOW);
	assert(r.empty === true && r.atRisk === false && r.leftAtEnd === 0, JSON.stringify(r));
});

check("a grant without an end date carries no expiry fields", () => {
	const r = forecast(grantSeries(240e6, 300e6, 1.5e6), grant(240e6, 300e6, null), NOW);
	assert(r.endsAt === null && r.atRisk === undefined, JSON.stringify(r));
});

check("an already expired grant carries no expiry fields", () => {
	const r = forecast(grantSeries(240e6, 300e6, 1.5e6), grant(240e6, 300e6, -1), NOW);
	assert(r.endsAt === null && r.atRisk === undefined, JSON.stringify(r));
});

if (failed) {
	console.error(`\n${failed} check(s) failed`);
	process.exit(1);
}
console.log("\nAll forecast checks passed.");
