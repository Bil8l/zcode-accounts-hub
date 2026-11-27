/**
 * forecast.js — burn-rate forecast for one plan balance, shared by the app's
 * front end (classic script, no imports) and Node tests (loaded with
 * vm.runInThisContext). Sets globalThis.zcaForecast = { forecast }.
 *
 * zcaForecast.forecast(samples, balance, now)
 *   samples — one balance's usage history, [[ms epoch, fraction 0..1], ...]
 *             (the history["<account key>|<balance id>"] arrays from
 *             /api/accounts), oldest first.
 *   balance — the balance object ({ period: "daily"|"one_time", periodEnd,
 *             expiresAt — seconds, remaining, total }). Optional.
 *   now     — ms epoch (defaults to Date.now()).
 *
 * Returns null when there is nothing worth showing (too few samples, too
 * short a span, or use going up), else:
 *   { ratePerHour,  // tokens per hour when the balance has a total, else fraction/hour
 *     runsOutAt,    // ms epoch when the balance hits 0 at this pace, or null
 *     beforeReset,  // true when runsOutAt is before the next refill/expiry
 *     label }       // plain English, e.g. "At this pace: empty around 15:40"
 *                    // or "Lasts until the refill"
 *
 * Only the last 3 hours are used, and only the samples after the most recent
 * refill jump inside them (a rise of more than 5% between samples): right
 * after a refill the quota sits near 100% and the pre-refill decline says
 * nothing about today's pace. The slope is a plain least-squares fit.
 */
(function () {
	"use strict";
	const WINDOW_MS = 3 * 3_600_000; // look at the last 3 hours
	const MIN_SPAN_MS = 20 * 60_000; // need at least 20 minutes of it
	const MIN_POINTS = 3;
	const JUMP = 0.05; // a rise above this between samples is a refill, not noise
	const MIN_RATE = 0.005; // below 0.5%/h the burn is not measurable

	function clock(ms) {
		return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	}

	function forecast(samples, balance, now) {
		now = now ?? Date.now();
		const pts = (Array.isArray(samples) ? samples : [])
			.filter((p) => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]))
			.slice()
			.sort((a, b) => a[0] - b[0])
			.filter((p) => p[0] >= now - WINDOW_MS && p[0] <= now);
		// Cut the window at the most recent refill jump, so only today's pace counts.
		for (let i = pts.length - 1; i > 0; i--) {
			if (pts[i][1] - pts[i - 1][1] > JUMP) {
				pts.splice(0, i);
				break;
			}
		}
		if (pts.length < MIN_POINTS) return null;
		if (pts[pts.length - 1][0] - pts[0][0] < MIN_SPAN_MS) return null;

		// Least-squares slope, hours on x, fraction on y.
		const t0 = pts[0][0];
		let sx = 0, sy = 0, sxx = 0, sxy = 0;
		for (const [t, y] of pts) {
			const x = (t - t0) / 3_600_000;
			sx += x;
			sy += y;
			sxx += x * x;
			sxy += x * y;
		}
		const n = pts.length;
		const denom = n * sxx - sx * sx;
		const slope = denom ? (n * sxy - sx * sy) / denom : 0; // fraction per hour
		if (slope > MIN_RATE) return null; // use is going up — nothing to forecast

		const total = balance?.total > 0 ? balance.total : 0;
		const frac = total ? balance.remaining / balance.total : pts[pts.length - 1][1];
		if (frac <= 0) return { ratePerHour: 0, runsOutAt: null, beforeReset: false, label: "Already empty" };

		const oneTime = balance?.period === "one_time";
		const resetSec = oneTime ? balance?.expiresAt : balance?.periodEnd;
		const reset = Number.isFinite(resetSec) && resetSec > now / 1000 ? resetSec * 1000 : null;

		if (slope <= -MIN_RATE) {
			const ratePerHour = total ? -slope * total : -slope;
			const runsOutAt = Math.round(now + (frac / -slope) * 3_600_000);
			const beforeReset = reset != null && runsOutAt < reset;
			const label = beforeReset
				? `At this pace: empty around ${clock(runsOutAt)}`
				: oneTime
					? "Won't run out before it expires"
					: "Lasts until the refill";
			return { ratePerHour, runsOutAt, beforeReset, label };
		}
		// Flat — no measurable burn in the window.
		return { ratePerHour: 0, runsOutAt: null, beforeReset: false, label: oneTime ? "Won't run out before it expires" : "Lasts until the refill" };
	}

	globalThis.zcaForecast = { forecast };
})();
