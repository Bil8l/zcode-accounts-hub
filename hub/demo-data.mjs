/**
 * demo-data.mjs — made-up accounts for ZCA_DEMO=1 (design and testing).
 *
 * Covers every state the window must render: main account with several
 * balances, a healthy one-time grant, a nearly used-up daily balance, a used-up
 * account, an account with no plan, a signed-out account and a duplicate.
 * Nothing here touches real sign-ins or T3 Code settings.
 */
const H = 3_600_000;
const DAY = 24 * H;
const TEN_MIN = 600_000;

export function demoState(now = Date.now()) {
	const sec = (ms) => Math.floor(ms / 1000);
	const refillMs = (() => {
		const d = new Date(now);
		d.setUTCHours(16, 0, 0, 0); // daily refill 16:00 UTC (midnight Beijing)
		if (d.getTime() <= now) d.setUTCDate(d.getUTCDate() + 1);
		return d.getTime();
	})();
	const nextRefill = sec(refillMs) - 1;
	const curStart = refillMs - DAY; // start of today's refill window, always ≤ now
	const todayHours = (now - curStart) / H;
	const GENTLE = 0.015; // fraction per hour the ordinary daily balances burn
	const FAST = 0.15; // acct-demo-low's GLM-5.4 burns ten times faster today
	// Early in the day a daily balance has just been refilled, so the remaining
	// shown follows today's burn curve (down from 100% at rate/hour) instead of
	// the fixed late-day value. That keeps the last history sample exactly at
	// the balance shown, and the forecast honest, right after a refill.
	const dailyLeft = (total, lateDay, rate) => (todayHours <= 3 ? Math.round(total * Math.max(0, Math.min(1, 1 - rate * todayHours))) : lateDay);
	const weekendEnd = sec(now + 62 * H);
	const startPlanEnd = sec(now + 30 * H);
	const bal = (id, model, planName, period, total, remaining, priority) => ({
		id,
		model,
		planName,
		period,
		priority,
		total,
		used: total - remaining,
		remaining,
		periodEnd: period === "daily" ? nextRefill : weekendEnd,
		expiresAt: period === "daily" ? nextRefill : weekendEnd,
	});
	const accounts = [
		{
			key: "main",
			isMain: true,
			tree: "C:\\Users\\demo\\.zcode",
			ok: true,
			user: { id: "u-main", name: "Lev", email: "lev.demo@example.com" },
			plans: [
				{ name: "ZCODE WEEKEND BUILD", endsAt: weekendEnd },
				{ name: "ZCode Start Plan", endsAt: startPlanEnd },
			],
			balances: [
				bal("b1", "GLM-5.4", "ZCode Start Plan", "daily", 3_000_000, dailyLeft(3_000_000, 1_840_000, GENTLE), 110),
				bal("b2", "GLM-5.3-Flash", "ZCODE WEEKEND BUILD", "one_time", 300_000_000, 271_500_000, 101),
				bal("b3", "GLM-5.3-Flash", "ZCode Start Plan", "daily", 5_000_000, dailyLeft(5_000_000, 4_920_000, GENTLE), 80),
			],
			t3: { connected: true, instanceId: "acpRegistry_local_acp", displayName: "ZCode", enabled: true, ours: false },
		},
		{
			key: "acct-demo-stock",
			isMain: false,
			tree: "C:\\Users\\demo\\.zcode-accounts\\acct-demo-stock\\.zcode",
			ok: true,
			user: { id: "u-stock", name: "Stock B_First", email: "stock.demo@example.com" },
			plans: [{ name: "ZCODE WEEKEND BUILD", endsAt: weekendEnd }],
			balances: [bal("b4", "GLM-5.3-Flash", "ZCODE WEEKEND BUILD", "one_time", 300_000_000, 299_950_000, 101)],
			t3: { connected: true, instanceId: "zcodeAcct_demo_stock", displayName: "ZCode · Stock B_First", enabled: true, ours: true },
		},
		{
			key: "acct-demo-low",
			isMain: false,
			tree: "C:\\Users\\demo\\.zcode-accounts\\acct-demo-low\\.zcode",
			ok: true,
			user: { id: "u-low", name: "Mira Low", email: "mira.demo@example.com" },
			plans: [{ name: "ZCode Start Plan", endsAt: startPlanEnd }],
			balances: [
				bal("b5", "GLM-5.4", "ZCode Start Plan", "daily", 3_000_000, dailyLeft(3_000_000, 240_000, FAST), 110),
				bal("b6", "GLM-5.3-Flash", "ZCode Start Plan", "daily", 5_000_000, dailyLeft(5_000_000, 0, GENTLE), 80),
			],
			t3: { connected: false },
		},
		{
			key: "acct-demo-empty",
			isMain: false,
			tree: "C:\\Users\\demo\\.zcode-accounts\\acct-demo-empty\\.zcode",
			ok: true,
			user: { id: "u-empty", name: "No Plan Account", email: "noplan.demo@example.com" },
			plans: [],
			balances: [],
			t3: { connected: false },
		},
		{
			key: "acct-demo-out",
			isMain: false,
			tree: "C:\\Users\\demo\\.zcode-accounts\\acct-demo-out\\.zcode",
			ok: false,
			error: "signed_out",
			user: { id: "u-out", name: "Expired Sign-in", email: "expired.demo@example.com" },
			t3: { connected: false },
		},
		{
			key: "acct-demo-dup",
			isMain: false,
			tree: "C:\\Users\\demo\\.zcode-accounts\\acct-demo-dup\\.zcode",
			ok: true,
			duplicateOf: "acct-demo-stock",
			user: { id: "u-stock", name: "Stock B_First", email: "stock.demo@example.com" },
			plans: [],
			balances: [],
			t3: { connected: false },
		},
	];
	// Usage history for the last 7 days: one sample every 10 min for the last
	// 24 h, hourly before that. Daily balances refill at 16:00 UTC — the line
	// jumps back up to ~100% at each refill — and one-time balances just
	// decline steadily. acct-demo-low's GLM-5.4 balance burns fast today (its
	// last ~3 h), so its forecast reads "runs out before the refill"; every
	// other line stays gentle enough to last until the refill.
	const history = {};
	const times = [];
	for (let t = now - 7 * DAY + H; t < now - DAY; t += H) times.push(t);
	for (let t = now - DAY; t <= now; t += TEN_MIN) times.push(t);
	const clamp01 = (f) => Math.max(0, Math.min(1, f));
	const wobble = (t, seed) => Math.sin(t / 4.7e6 + seed * 12.9898) * 0.003;
	for (const a of accounts) {
		for (const b of a.balances ?? []) {
			const end = b.total ? b.remaining / b.total : 0;
			const seed = [...`${a.key}|${b.id}`].reduce((s, c) => s + c.charCodeAt(0), 0);
			const rate = a.key === "acct-demo-low" && b.id === "b5" ? FAST : GENTLE; // the clearly fast burn today
			const f = (t) => {
				if (b.period !== "daily") {
					// One-time grant: one steady decline across the whole week.
					const start = Math.min(1, end + Math.min(1 - end, 0.08) + 0.02);
					return clamp01(end + (start - end) * ((now - t) / (7 * DAY)) ** 1.2 + wobble(t, seed));
				}
				if (t >= curStart) {
					// Today's window: back up to 100% at the refill, then down —
					// a straight tail into the current level (gentle on every
					// account except the fast burn) and, when more than 3 h old,
					// a front-loaded decline before it.
					if (todayHours <= 3) return clamp01(1 - rate * ((t - curStart) / H) + wobble(t, seed));
					if (t >= now - 3 * H) return clamp01(end + rate * ((now - t) / H) + wobble(t, seed));
					const fJoin = Math.min(1, end + rate * 3);
					const k = (now - 3 * H - t) / (now - 3 * H - curStart);
					return clamp01(fJoin + (1 - fJoin) * k ** 1.5 + wobble(t, seed));
				}
				// A past window: back up to ~100% at the refill, then down to a
				// per-day level, burning faster as the day goes on.
				const wi = Math.ceil((curStart - t) / DAY);
				const wEnd = curStart - (wi - 1) * DAY;
				const fStart = 0.97 + ((seed * 7 + wi * 13) % 4) / 100;
				const fEnd = 0.55 + ((seed * 11 + wi * 29) % 25) / 100;
				const k = clamp01((wEnd - t) / DAY);
				return clamp01(fEnd + (fStart - fEnd) * k ** 1.5 + wobble(t, seed));
			};
			const pts = times.map((t) => [t, f(t)]);
			pts[pts.length - 1][1] = end; // the last sample is exactly the balance shown now
			history[`${a.key}|${b.id}`] = pts;
		}
	}
	return { accounts, history };
}
