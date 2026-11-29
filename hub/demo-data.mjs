/**
 * demo-data.mjs: made-up accounts for ZCA_DEMO=1 (design and testing).
 *
 * Covers every state the window must render: the ~/.zcode account with several
 * balances (connected through T3 Code's own provider, like a real install), a
 * healthy one-time grant, a nearly used-up daily balance, a used-up account, an
 * account with no plan, a signed-out account and a duplicate.
 * Nothing here touches real sign-ins or T3 Code settings.
 */
const H = 3_600_000;
const DAY = 24 * H;
const TEN_MIN = 600_000;

export function demoState(now = Date.now()) {
	const sec = (ms) => Math.floor(ms / 1000);
	// Daily refill always ~7 h ahead (on the hour), so every demo state (low,
	// used up, fast burn) looks the same whatever time the demo runs at. A real
	// 16:00 UTC refill would make screenshots taken just after it all ~100%.
	const refillMs = Math.ceil((now + 7 * H) / H) * H;
	const nextRefill = sec(refillMs) - 1;
	const curStart = refillMs - DAY; // start of today's refill window, always ≤ now
	const GENTLE = 0.015; // fraction per hour the ordinary daily balances burn
	const FAST = 0.15; // acct-demo-low's GLM-5.4 burns ten times faster today
	const weekendEnd = sec(now + 62 * H);
	// Stock's grant ends before Lev's, so "Use first" puts it on top although
	// Lev has more tokens at risk: the grant that ends first is used first.
	// At Stock's pace (5M/h) 55 h still uses all 230M, so it stays "on pace".
	// Lev keeps the higher % left, so "Most left" and "Use first" differ.
	const stockGrantEnd = sec(now + 55 * H);
	const startPlanEnd = sec(now + 30 * H);
	const bal = (id, model, planName, period, total, remaining, priority, end = weekendEnd) => ({
		id,
		model,
		planName,
		period,
		priority,
		total,
		used: total - remaining,
		remaining,
		periodEnd: period === "daily" ? nextRefill : end,
		expiresAt: period === "daily" ? nextRefill : end,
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
				bal("b1", "GLM-5.4", "ZCode Start Plan", "daily", 3_000_000, 1_840_000, 110),
				bal("b2", "GLM-5.3-Flash", "ZCODE WEEKEND BUILD", "one_time", 300_000_000, 240_000_000, 101),
				bal("b3", "GLM-5.3-Flash", "ZCode Start Plan", "daily", 5_000_000, 4_000_000, 80),
			],
			t3: { connected: true, instanceId: "acpRegistry_local_acp", displayName: "ZCode", enabled: true, ours: false },
		},
		{
			key: "acct-demo-stock",
			isMain: false,
			tree: "C:\\Users\\demo\\.zcode-accounts\\acct-demo-stock\\.zcode",
			ok: true,
			user: { id: "u-stock", name: "Stock B_First", email: "stock.demo@example.com" },
			plans: [{ name: "ZCODE WEEKEND BUILD", endsAt: stockGrantEnd }],
			balances: [bal("b4", "GLM-5.3-Flash", "ZCODE WEEKEND BUILD", "one_time", 300_000_000, 230_000_000, 101, stockGrantEnd)],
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
				bal("b5", "GLM-5.4", "ZCode Start Plan", "daily", 3_000_000, 240_000, 110),
				bal("b6", "GLM-5.3-Flash", "ZCode Start Plan", "daily", 5_000_000, 0, 80),
			],
			t3: { connected: false },
			autoOff: refillMs, // the switcher disconnected her while used up; back at the daily refill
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
	// 24 h, hourly before that. Daily balances refill ~7 h from now (see refillMs). The line
	// jumps back up to ~100% at each refill. acct-demo-low's GLM-5.4 balance
	// burns fast today (its last ~3 h), so its forecast reads "empty around";
	// every other daily line stays gentle enough to last until the refill.
	// One-time grants only ever go down, at a set pace over the last 3 h:
	// Lev's Weekend Build too slowly to use it all before it ends 62 h from now
	// (tokens would expire unused), Stock's fast enough to use it all in time.
	const ONE_TIME_RATE = { "main|b2": 1_500_000, "acct-demo-stock|b4": 5_000_000 }; // tokens per hour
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
					// One-time grant: no wobble (it never goes back up), a straight
					// tail at its set pace, and a slower decline over the week before.
					const r = (ONE_TIME_RATE[`${a.key}|${b.id}`] ?? 0) / b.total;
					if (t >= now - 3 * H) return clamp01(end + r * ((now - t) / H));
					const fJoin = Math.min(1, end + r * 3);
					const start = Math.min(1, fJoin + 0.05);
					return clamp01(fJoin + (start - fJoin) * ((now - 3 * H - t) / (7 * DAY - 3 * H)) ** 1.2);
				}
				if (t >= curStart) {
					// Today's window: back up to 100% at the refill, then down:
					// a straight tail into the current level (gentle on every
					// account except the fast burn) and, when more than 3 h old,
					// a front-loaded decline before it.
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
	// Last use (what usage.mjs reads from raw token counts on a real install):
	// Lev and Stock are in use right now, Mira was used 25 min ago, the rest never.
	const used = {
		main: { at: now - 40_000, approx: false, inUse: true },
		"acct-demo-stock": { at: now - 2 * 60_000, approx: false, inUse: true },
		"acct-demo-low": { at: now - 25 * 60_000, approx: false, inUse: false },
	};
	for (const a of accounts) a.lastUsed = used[a.key] ?? null;
	// ZCode · Auto, connected, with a short switch log (newest first, as the server sends it):
	// Mira ran out, so the next chats went to Stock (the "Next up" account);
	// the switcher also disconnected her provider from T3 Code until the refill.
	const auto = {
		connected: true,
		enabled: true,
		log: [
			{ t: now - 2 * 60_000, event: "pick", acct: "acct-demo-stock" },
			{ t: now - 24 * 60_000, event: "t3-out", acct: "acct-demo-low" },
			{ t: now - 25 * 60_000, event: "used-up", acct: "acct-demo-low", next: "acct-demo-stock" },
			{ t: now - 70 * 60_000, event: "pick", acct: "acct-demo-low" },
		],
	};
	return { accounts, history, auto };
}
