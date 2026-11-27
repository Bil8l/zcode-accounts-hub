/**
 * forecast.js: burn-rate forecast for one plan balance, shared by the app's
 * front end (classic script, no imports) and Node tests (loaded with
 * vm.runInThisContext). Sets globalThis.zcaForecast = { forecast }.
 * Numbers only: app.js turns them into words.
 *
 * zcaForecast.forecast(samples, balance, now)
 *   samples: one balance's usage history, [[ms epoch, fraction 0..1], ...]
 *            (the history["<account key>|<balance id>"] arrays from
 *            /api/accounts), oldest first.
 *   balance: the balance object ({ period: "daily"|"one_time", periodEnd and
 *            expiresAt in seconds, remaining, total }). Optional.
 *   now:     ms epoch (defaults to Date.now()).
 *
 * Returns null when there is nothing worth showing (too few samples, too
 * short a span, or use going up), else:
 *   { oneTime,      // a one-time grant (it expires) rather than a refilling plan
 *     endsAt,       // ms epoch of the next refill (daily) or the expiry (one-time), or null
 *     empty,        // nothing left
 *     ratePerHour,  // tokens per hour when the balance has a total, else fraction/hour
 *     runsOutAt,    // ms epoch when the balance hits 0 at this pace, or null
 *     beforeReset,  // true when runsOutAt is before endsAt
 *     // One-time grants with a total and an end date only (else undefined):
 *     leftAtEnd,    // tokens still left at endsAt at this pace: they expire unused
 *     needPerHour,  // tokens per hour that would use the whole balance by endsAt
 *     atRisk }      // true when leftAtEnd is more than 1% of the grant
 *
 * Only the last 3 hours are used, and only the samples after the most recent
 * refill jump inside them (a rise of more than 5% between samples): right
 * after a refill the quota sits near 100% and the pre-refill decline says
 * nothing about today's pace. The slope is a plain least-squares fit.
 *
 * A refilling plan counts a burn under 0.5%/h as none. A one-time grant keeps
 * any decline: it only ever goes down, and a slow pace is exactly what puts
 * its tokens at risk of expiring unused.
 */
(function () {
	"use strict";
	const WINDOW_MS = 3 * 3_600_000; // look at the last 3 hours
	const MIN_SPAN_MS = 20 * 60_000; // need at least 20 minutes of it
	const MIN_POINTS = 3;
	const JUMP = 0.05; // a rise above this between samples is a refill, not noise
	const MIN_RATE = 0.005; // below 0.5%/h a refilling plan's burn is not measurable
	const AT_RISK = 0.01; // more than 1% of a grant left at its end is worth a warning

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
		if (slope > MIN_RATE) return null; // use is going up: nothing to forecast

		const total = balance?.total > 0 ? balance.total : 0;
		const frac = Math.max(0, total ? balance.remaining / total : pts[pts.length - 1][1]);
		const oneTime = balance?.period === "one_time";
		const endSec = oneTime ? balance?.expiresAt : balance?.periodEnd;
		const endsAt = Number.isFinite(endSec) && endSec > now / 1000 ? endSec * 1000 : null;

		const burn = oneTime ? Math.max(0, -slope) : slope <= -MIN_RATE ? -slope : 0; // fraction per hour
		const ratePerHour = total ? burn * total : burn;
		const runsOutAt = frac > 0 && burn > 0 ? Math.round(now + (frac / burn) * 3_600_000) : null;
		const r = { oneTime, endsAt, empty: frac <= 0, ratePerHour, runsOutAt, beforeReset: runsOutAt != null && endsAt != null && runsOutAt < endsAt };
		if (oneTime && total && endsAt != null) {
			const hours = (endsAt - now) / 3_600_000;
			r.leftAtEnd = Math.max(0, frac - burn * hours) * total;
			r.needPerHour = (frac * total) / hours;
			r.atRisk = r.leftAtEnd > AT_RISK * total;
		}
		return r;
	}

	globalThis.zcaForecast = { forecast };
})();
