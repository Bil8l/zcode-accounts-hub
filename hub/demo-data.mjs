/**
 * demo-data.mjs — made-up accounts for ZCA_DEMO=1 (design and testing).
 *
 * Covers every state the window must render: main account with several
 * balances, a healthy one-time grant, a nearly used-up daily balance, a used-up
 * account, an account with no plan, a signed-out account and a duplicate.
 * Nothing here touches real sign-ins or T3 Code settings.
 */
const H = 3_600_000;

export function demoState(now = Date.now()) {
	const sec = (ms) => Math.floor(ms / 1000);
	const nextRefill = (() => {
		const d = new Date(now);
		d.setUTCHours(16, 0, 0, 0); // daily refill 16:00 UTC (midnight Beijing)
		if (d.getTime() <= now) d.setUTCDate(d.getUTCDate() + 1);
		return sec(d.getTime()) - 1;
	})();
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
				bal("b1", "GLM-5.4", "ZCode Start Plan", "daily", 3_000_000, 1_840_000, 110),
				bal("b2", "GLM-5.3-Flash", "ZCODE WEEKEND BUILD", "one_time", 300_000_000, 271_500_000, 101),
				bal("b3", "GLM-5.3-Flash", "ZCode Start Plan", "daily", 5_000_000, 4_920_000, 80),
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
				bal("b5", "GLM-5.4", "ZCode Start Plan", "daily", 3_000_000, 240_000, 110),
				bal("b6", "GLM-5.3-Flash", "ZCode Start Plan", "daily", 5_000_000, 0, 80),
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
	// Usage history: falling lines over the last ~10 hours, one sample every 10 min.
	const history = {};
	for (const a of accounts) {
		for (const b of a.balances ?? []) {
			const end = b.total ? b.remaining / b.total : 0;
			const start = Math.min(1, end + (b.period === "daily" ? 0.35 : 0.08));
			const pts = [];
			for (let i = 60; i >= 0; i--) {
				const k = (60 - i) / 60;
				const wobble = Math.sin(i * 1.7) * 0.004;
				pts.push([now - i * 10 * 60_000, Math.max(0, start + (end - start) * k ** 1.4 + wobble)]);
			}
			pts[pts.length - 1][1] = end;
			history[`${a.key}|${b.id}`] = pts;
		}
	}
	return { accounts, history };
}
