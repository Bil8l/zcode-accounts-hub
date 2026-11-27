/**
 * balance-probe.mjs — prints ONE JSON line describing one ZCode account:
 * who is signed in and every plan balance Z.AI reports for it.
 *
 * Run once per account with ZCODE_HOME=<account tree> (unset = main ~/.zcode).
 * It is a separate process per account because the bridge modules it reuses
 * fix their data paths at import time.
 *
 * Output: {"ok":true,"user":{...},"plans":[...],"balances":[...],"serverTime":n}
 *      or {"ok":false,"user":{...}|null,"error":"<kind>"}
 * Never prints tokens or keys.
 */
const DIST = "file:///C:/Users/Workstation/AppData/Roaming/npm/node_modules/zcode-acp-server/dist/";
const BALANCE_URL = "https://zcode.z.ai/api/v1/zcode-plan/billing/balance";
const TIMEOUT_MS = 10_000;

const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

let user = null;
try {
	const { readCredentialStoreSync } = await import(DIST + "backend/credential-store.js");
	const info = JSON.parse(readCredentialStoreSync()["oauth:zai:user_info"] ?? "null");
	if (info) user = { id: String(info.id ?? info.user_id ?? ""), name: info.name ?? info.nickname ?? "", email: info.email ?? "" };
} catch {
	/* unreadable store → reported as not signed in below */
}
if (!user?.id) {
	out({ ok: false, user: null, error: "not_signed_in" });
	process.exit(0);
}

const { readZcodeAccountAuth } = await import(DIST + "quota/startplan.js");
const auth = readZcodeAccountAuth();
if (!auth) {
	out({ ok: false, user, error: "no_device_id" });
	process.exit(0);
}

try {
	const resp = await fetch(BALANCE_URL, {
		headers: {
			Accept: "application/json",
			Authorization: auth.jwt.startsWith("Bearer ") ? auth.jwt : `Bearer ${auth.jwt}`,
			"X-Device-Mid": auth.deviceMid,
		},
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (resp.status === 401 || resp.status === 403) {
		out({ ok: false, user, error: "signed_out" });
		process.exit(0);
	}
	const body = await resp.json();
	if (typeof body.code === "number" && body.code !== 0) {
		out({ ok: false, user, error: `api_${body.code}` });
		process.exit(0);
	}
	const data = body.data ?? {};
	const plans = (data.plans ?? []).map((p) => ({
		userPlanId: p.user_plan_id,
		planId: p.plan_id,
		name: p.name,
		status: p.status,
		startsAt: p.starts_at,
		endsAt: p.ends_at,
		periods: Object.fromEntries((p.entitlements ?? []).map((e) => [e.entitlement_id, e.period])),
	}));
	const balances = (data.balances ?? []).map((b) => {
		const plan = plans.find((p) => p.userPlanId === b.user_plan_id || p.planId === b.plan_id);
		return {
			id: b.bucket_id ?? `${b.plan_id}:${b.entitlement_id}`,
			model: b.show_name,
			planName: plan?.name ?? b.plan_id,
			period: plan?.periods?.[b.entitlement_id] ?? null, // "daily" | "one_time" | ...
			priority: b.priority ?? 0,
			total: b.total_units ?? 0,
			used: b.used_units ?? 0,
			remaining: b.available_units ?? b.remaining_units ?? 0,
			periodEnd: b.period_end ?? null,
			expiresAt: b.expires_at ?? null,
		};
	});
	out({ ok: true, user, plans, balances, serverTime: data.server_time ?? null });
} catch (e) {
	out({ ok: false, user, error: e?.name === "TimeoutError" ? "timeout" : "network" });
}
