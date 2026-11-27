/**
 * test-forecast.mjs — quick assertions for hub/static/forecast.js. Plain Node,
 * no framework, no npm installs.
 *
 * Run: node hub/tools/test-forecast.mjs   — prints one line per check, exits 0
 * when all pass, 1 otherwise.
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

check("forecast is exposed as globalThis.zcaForecast.forecast", () => {
	assert(typeof forecast === "function", "zcaForecast.forecast missing");
});

check("too little data -> null (fewer than 3 samples)", () => {
	assert(forecast([[NOW - 2 * H, 0.5], [NOW - H, 0.4], [NOW, 0.3]].slice(0, 2), dailyBalance(0.3, 1e6), NOW) === null, "expected null for 2 samples");
});

check("too little data -> null (samples span under 20 minutes)", () => {
	const pts = [[NOW - 10 * 60_000, 0.5], [NOW - 5 * 60_000, 0.45], [NOW, 0.4]];
	assert(forecast(pts, dailyBalance(0.4, 1e6), NOW) === null, "expected null for a 10-minute span");
});

check("flat history -> 'Lasts until the refill', no runsOutAt", () => {
	const pts = series(3, () => 0.5 + Math.sin(NOW / 600_000) * 0.001);
	const r = forecast(pts, dailyBalance(1.5e6, 3e6), NOW);
	assert(r != null, "expected a result for flat data");
	assert(r.label === "Lasts until the refill", `label was "${r.label}"`);
	assert(r.runsOutAt === null, "runsOutAt should be null");
	assert(r.beforeReset === false, "beforeReset should be false");
	assert(r.ratePerHour === 0, "ratePerHour should be 0");
});

check("fast burn -> runsOutAt before the refill", () => {
	// 50% -> 10% over the last 3 hours; refill (periodEnd) is 5 h away.
	const pts = series(3, (k) => 0.5 - 0.4 * k);
	const r = forecast(pts, dailyBalance(0.3e6, 3e6), NOW);
	assert(r != null, "expected a result");
	assert(r.beforeReset === true, "beforeReset should be true");
	assert(r.runsOutAt > NOW && r.runsOutAt < sec(NOW + 5 * H) * 1000, `runsOutAt ${r.runsOutAt} not before the refill`);
	assert(r.label.startsWith("At this pace: empty around "), `label was "${r.label}"`);
	assert(Math.abs(r.ratePerHour - 0.4e6) < 0.05e6, `ratePerHour was ${r.ratePerHour}, expected ~400000 tokens/h`);
});

check("fast one-time burn past expiry -> 'Won't run out before it expires'", () => {
	const pts = series(3, (k) => 0.9 - 0.001 * k);
	const bal = { period: "one_time", expiresAt: sec(NOW + 30 * 24 * H), total: 3e6, remaining: 2.7e6 };
	const r = forecast(pts, bal, NOW);
	assert(r != null, "expected a result");
	assert(r.label === "Won't run out before it expires", `label was "${r.label}"`);
	assert(r.beforeReset === false, "beforeReset should be false");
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
	const r = forecast(built, dailyBalance(0.85e6, 1e6, 12), NOW); // refill 12 h away, runsOutAt ≈ 8.5 h
	assert(r != null, "expected a result");
	assert(r.ratePerHour > 0.08e6, `ratePerHour was ${r.ratePerHour}, expected the post-jump ~100000 tokens/h`);
	assert(r.beforeReset === true, "beforeReset should be true");
	assert(r.runsOutAt > NOW + 7 * H && r.runsOutAt < NOW + 10 * H, `runsOutAt ${r.runsOutAt} not consistent with the post-jump pace`);
});

check("rising use -> null (no measurable decline to forecast)", () => {
	const pts = series(3, (k) => 0.5 + 0.2 * k);
	assert(forecast(pts, dailyBalance(1.4e6, 3e6), NOW) === null, "expected null for rising data");
});

check("an empty balance reports 'Already empty'", () => {
	const pts = series(3, (k) => 0.3 - 0.1 * k);
	const r = forecast(pts, dailyBalance(0, 5e6), NOW);
	assert(r != null, "expected a result");
	assert(r.label === "Already empty", `label was "${r.label}"`);
	assert(r.runsOutAt === null, "runsOutAt should be null");
});

if (failed) {
	console.error(`\n${failed} check(s) failed`);
	process.exit(1);
}
console.log("\nAll forecast checks passed.");
