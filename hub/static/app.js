/**
 * app.js, the UI of "ZCode Accounts": a summary strip, a sort/filter toolbar,
 * one compact row per account (expand it for the balances with a burn-rate
 * forecast, the nickname editor, a usage chart with a range switch and a
 * hover/focus readout, plan end dates, the T3 Code status and the
 * Connect / Disconnect / Remove actions), plus the "Add account" and "Connect
 * to T3 Code" tabs and an Updates card in Settings (one-click self-update,
 * never shown in demo mode). Plain browser script, no build step.
 *
 * Structure: one `state` object; render functions that return an HTML string
 * per section; and keyed lists that replace only the rows whose HTML changed,
 * so a focused row, an armed Remove button or an open <details> survive the
 * automatic refresh. Relative times ("refills in 3h 12m") live in [data-in]
 * elements that a clock tick updates without re-rendering. The server sets the
 * refresh pace (Settings) and the page asks again at nextAt; see load(). The
 * API token is injected by the server into window.ZCA_TOKEN; forecast math
 * comes from forecast.js (zcaForecast) and every transition from the motion
 * toolkit (motion.js, window.zcaMotion): sliding tab indicator, cross-fading
 * panels, bars and figures that animate from their previous value across a
 * re-render (keyed by data-slot into the lastVals map), grid-rows row
 * expansion, first-load stagger, dissolving removed rows, spinner→check
 * connect buttons and toasts instead of alert().
 *
 * Screenshot hooks, read once from the URL hash and never stored:
 *   #accounts&expand=all        start with every row expanded
 *   #accounts&expand=<key,key>  …only those rows
 *   #accounts&range=week|day    chart range without touching localStorage
 *   #accounts&sort=recent       sort without touching localStorage (any SORTS key)
 *   #add&login=1                start a sign-in on load (demo mode only)
 *   …&static                    motion static-capture guard (final states only)
 */
(() => {
"use strict";

const TOKEN = window.ZCA_TOKEN;
const $ = (id) => document.getElementById(id);
const api = (p, opts = {}) => fetch(p, { ...opts, headers: { "x-app-token": TOKEN } }).then((r) => r.json());
const TABS = ["accounts", "add", "connect", "settings"]; // settings opens from the gear button, not a tab
const ICON_CHEV = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>';

const state = {
	data: null, // last /api/accounts answer: { accounts, history, connect, at, demo? }
	offline: false, // the last load failed
	expanded: new Set(), // keys of the open rows
	login: { state: "idle" }, // last /api/login/status answer
	sort: "use", // a key of SORTS: "use" use first (rank.js) · "quota" most % left · "recent" recently used
	hideNoPlan: false, // hide accounts without balances
	range: "day", // chart range: "day" (last 24 h) or "week" (7 days)
	renaming: null, // key of the account whose nickname editor is open
	autoLogOpen: false, // the Auto card's "Recent switches" is open (kept across refreshes)
	loading: false, // a load() is in flight
	settings: { lowPct: 20 }, // /api/settings answer (the server keeps them)
	update: null, // last /api/update/status answer (hidden entirely in demo mode)
};

/* ---------- formatting ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");
/** Compact token count: 1.84M, 299.95M, 240k, 999 (at most two decimals). */
const fmtUnits = (n) => {
	const unit = n >= 1e9 ? 1e9 : n >= 1e6 ? 1e6 : n >= 1e3 ? 1e3 : 1;
	return unit === 1 ? String(Math.round(n)) : String(Number((n / unit).toFixed(2))) + { 1e9: "B", 1e6: "M", 1e3: "k" }[unit];
};
const fmtIn = (sec) => {
	const ms = sec * 1000 - Date.now();
	if (ms <= 0) return "now";
	const h = Math.floor(ms / 3.6e6), m = Math.floor((ms % 3.6e6) / 6e4);
	if (h >= 48) return `${Math.round(h / 24)} days`;
	return h ? `${h}h ${m}m` : `${m}m`;
};
const fmtDate = (sec) => new Date(sec * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const fmtClock = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const planLabel = (s) => String(s ?? "").replace(/^zcode\s+/i, "").replace(/\b\w/g, (c) => c.toUpperCase());
const pct = (f) => (f > 0 && f < 0.005 ? "<1%" : `${Math.round(f * 100)}%`);
const pct1 = (f) => `${Math.round(f * 1000) / 10}%`;
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? "just now" : `${Math.round(s / 60)} min ago`; };
/** "used 4 min ago", "used 3 h ago", "used 2 days ago"; "~" when the reading gap makes the time rough. */
function usedAgo(u) {
	const m = Math.max(0, Math.round((Date.now() - u.at) / 60_000));
	const span = m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
	return `used ${u.approx && m >= 1 ? "~" : ""}${span}`;
}
/** The "In use" tag or the muted "used … ago" after the name; nothing for an account never seen in use. */
function usedHtml(a) {
	const u = a.lastUsed;
	if (!u) return "";
	if (u.inUse) return `<span class="tag tag-live" title="Its quota went down in the last 5 minutes">In use</span>`;
	return `<span class="row-used" title="${esc(fmtDate(u.at / 1000))}">${usedAgo(u)}</span>`;
}
/** Share of a balance that is left, 0 to 1. Without a total anything left counts as full. */
const frac = (b) => (b.total > 0 ? Math.max(0, Math.min(1, b.remaining / b.total)) : b.remaining > 0 ? 1 : 0);
/** ok / warn / bad: the only colors that carry a meaning. */
const lowLine = () => (state.settings.lowPct ?? 20) / 100; // Settings: "Mark an account Low below"
const level = (f) => (f > 0.5 ? "ok" : f > lowLine() ? "warn" : "bad");
/** A quota bar. The fill animates via zcaMotion.setBar (scaleX); `slot` keys it
 * for the value-animation pass so a re-rendered bar starts at its old fraction. */
const barHtml = (f, slot) => `<span class="bar" aria-hidden="true"><i data-frac="${(f <= 0 ? 0 : Math.max(f, 0.012)).toFixed(4)}"${slot ? ` data-slot="${esc(slot)}"` : ""} style="--c:var(--${level(f)})"></i></span>`;

/* ---------- accounts ---------- */
const balancesOf = (a) => (a.balances ?? []).slice().sort((x, y) => (y.priority ?? 0) - (x.priority ?? 0));
/** Display name: the nickname when one is set, else the Z.AI account name, else the folder key. */
const accountName = (a) => a.label || a.user?.name || a.key;
/** The name behind the nickname (shown as secondary text / title when renamed). */
const originalName = (a) => a.user?.name || a.key;
const nameOf = (key) => { const a = state.data?.accounts.find((x) => x.key === key); return a ? accountName(a) : key; };
const domId = (key) => key.replace(/[^\w-]/g, "_");
const initial = (name) => esc(name[0]?.toUpperCase() || "?");
const AVATAR_COLORS = 5; // --series-1 to --series-5 feed the avatar chip tints in app.css
/** Deterministic chip color (1 to AVATAR_COLORS) hashed from the stable key, so renames and re-sorts keep it. */
const avatarColor = (a) => {
	const s = a.key ?? accountName(a);
	let h = 0;
	for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) >>> 0;
	return (h % AVATAR_COLORS) + 1;
};

/** One entry per model with that model's balances summed: what a collapsed row shows. */
function mergedBalances(a) {
	const out = new Map();
	for (const b of balancesOf(a)) {
		const m = out.get(b.model) ?? { model: b.model, remaining: 0, total: 0 };
		m.remaining += b.remaining;
		m.total += b.total;
		out.set(b.model, m);
	}
	return [...out.values()];
}

function accountStatus(a) {
	if (a.duplicateOf) return { tone: "warn", label: "Duplicate" };
	if (!a.ok) {
		if (a.error === "timeout" || a.error === "network") return { tone: "warn", label: "Offline" };
		if (a.error === "no_device_id") return { tone: "warn", label: "Setup needed" };
		return { tone: "bad", label: { not_signed_in: "Not signed in", signed_out: "Signed out" }[a.error] ?? "Error" };
	}
	if (!balancesOf(a).length) return { tone: "mute", label: "No plan" };
	const best = Math.max(...a.balances.map(frac));
	if (best <= 0) return { tone: "bad", label: "Used up" };
	if (best <= lowLine()) return { tone: "warn", label: "Low" };
	return { tone: "ok", label: "Ready" };
}
const statusHtml = (s) => `<span class="status st-${s.tone}"><i class="dot" aria-hidden="true"></i>${s.label}</span>`;

/** Why an account has no bars: [note for the row, sentence for the expanded row]. */
const PROBLEMS = {
	offline: ["Can't reach Z.AI", "Can't reach Z.AI right now. Press <b>Refresh</b> to try again."],
	setup: ["Setup needed", "This account isn't fully set up yet."],
	error: ["Couldn't read this account", "Couldn't read this account right now. Press <b>Refresh</b> to try again."],
};
function accountProblem(a) {
	if (a.duplicateOf) return [`Same account as ${nameOf(a.duplicateOf)}`, `This is the same Z.AI account as <b>${esc(nameOf(a.duplicateOf))}</b>. You can remove it.`];
	if (!a.ok) {
		if (a.error === "signed_out") return ["Sign-in expired", "The sign-in expired. Add the account again under <b>Add account</b>."];
		if (a.error === "not_signed_in") return ["No sign-in", "This folder has no sign-in. Add the account again under <b>Add account</b>."];
		return PROBLEMS[a.error === "timeout" || a.error === "network" ? "offline" : a.error === "no_device_id" ? "setup" : "error"];
	}
	if (!balancesOf(a).length) return ["No plan on this account", "No ZCode plan on this account."];
	return null;
}

/** One line for the card's T3 status. The provider is "ZCode · <name>". The card header already shows that name, so it isn't repeated here. */
function t3Text(a) {
	if (a.t3?.connected) return `Connected${a.t3.enabled === false ? " (off in T3 Code)" : ""}`;
	if (a.autoOff) return `Disconnected until ${fmtWhen(a.autoOff)}. It reconnects on its own when the quota returns.`;
	return "Not in T3 Code";
}
/** Whether this account can be its own T3 Code provider (not a duplicate or one without a sign-in). */
const canConnect = (a) => !!a.user?.id && !a.duplicateOf && a.error !== "signed_out" && a.error !== "not_signed_in";
/** The one T3 Code action this account allows, if any. Every account gets the
 * same buttons, whoever set up its provider; the label sits in its own span so
 * the busy text can change while the spinner→check icon stays. */
function t3Button(a) {
	if (!canConnect(a)) return "";
	if (!a.t3?.connected) return `<button class="btn btn-primary" type="button" data-act="connect" data-key="${esc(a.key)}"><span class="btn-label">Connect to T3 Code</span></button>`;
	return `<button class="btn" type="button" data-act="disconnect" data-key="${esc(a.key)}"><span class="btn-label">Disconnect</span></button>`;
}
// Remove is on every account; the two-step confirm guards the click.
const removeButton = (a) => `<button class="btn btn-danger" type="button" data-act="remove" data-key="${esc(a.key)}">Remove</button>`;

/** Totals over every listed account. A duplicate folder is the same Z.AI account, so it is skipped. */
function summaryData() {
	const accounts = state.data.accounts.filter((a) => !a.duplicateOf);
	const models = new Map();
	let ready = 0, low = 0, nextRefill = null;
	for (const a of accounts) {
		const { label } = accountStatus(a);
		if (label === "Ready") ready++;
		else if (label === "Low") low++;
		for (const b of balancesOf(a)) {
			const m = models.get(b.model) ?? { model: b.model, remaining: 0 };
			m.remaining += b.remaining;
			models.set(b.model, m);
			if (b.period !== "one_time" && b.periodEnd * 1000 > Date.now()) nextRefill = Math.min(nextRefill ?? Infinity, b.periodEnd);
		}
	}
	const order = (x, y) => (modelIndex.get(x.model) ?? 0) - (modelIndex.get(y.model) ?? 0);
	return { accounts, models: [...models.values()].sort(order), ready, low, nextRefill };
}

/* ---------- sort & filter ---------- */
/** The account's best % left across balances (what "Ready / Low / Used up" uses). Accounts without balances rank last. */
const bestFrac = (a) => { const list = balancesOf(a); return list.length ? Math.max(...list.map(frac)) : -1; };
/** Each sort compares precomputed keys { frac, use, useRank, usedAt, name } (see sortKeys). */
const SORTS = {
	quota: (x, y) => y.frac - x.frac,
	// The account to use next (rank.js): the grant that expires soonest, then most tokens that would expire unused, then most % left.
	use: (x, y) => window.zcaRank.compareUse(x.use, y.use),
	// In use first, then most recently used, then never used.
	recent: (x, y) => y.useRank - x.useRank || y.usedAt - x.usedAt,
};
/** Saved sorts that no longer have a button, and what they open as. */
const OLD_SORTS = { runout: "use", least: "use", name: "use" };
/** Sort keys for every account, computed once per render: the forecast re-reads the whole history on every call. */
function sortKeys(accounts) {
	const now = Date.now();
	return new Map(accounts.map((a) => [a, {
		frac: bestFrac(a),
		use: window.zcaRank.useKey(a, accountProblem(a) ? 0 : expiringTokens(a), now),
		useRank: a.lastUsed?.inUse ? 2 : a.lastUsed ? 1 : 0,
		usedAt: a.lastUsed?.at ?? 0,
		name: accountName(a),
	}]));
}
const byThenName = (by, keys) => (x, y) => by(keys.get(x), keys.get(y)) || keys.get(x).name.localeCompare(keys.get(y).name) || x.key.localeCompare(y.key);
/** Key of the account to use next, whatever the list is sorted by (the "Next up" tag); null when none can take work. */
let nextUpKey = null;
/** The accounts tab list, sorted per the toolbar; ties always break by name. Also sets nextUpKey. */
function sortedAccounts() {
	const keys = sortKeys(state.data.accounts);
	// By name first, so a tie goes to the same account the "Use first" list puts on top.
	const byName = state.data.accounts.slice().sort(byThenName(() => 0, keys));
	nextUpKey = window.zcaRank.nextUp(byName.map((a) => [a, keys.get(a).use]))?.key ?? null;
	const list = state.data.accounts.filter((a) => !state.hideNoPlan || balancesOf(a).length);
	return list.sort(byThenName(SORTS[state.sort] ?? SORTS.use, keys));
}

/* ---------- chart series: a color per model, a dash per extra balance of that model ---------- */
const SERIES = 5;
const DASHES = ["", "5 3", "1.5 3", "8 3 1.5 3"];
let modelIndex = new Map(); // model → palette slot, ordered by use priority, then name
function indexModels(accounts) {
	const top = new Map();
	for (const a of accounts) for (const b of balancesOf(a)) top.set(b.model, Math.max(top.get(b.model) ?? -Infinity, b.priority ?? 0));
	modelIndex = new Map([...top].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([m], i) => [m, i]));
}
const seriesColor = (model) => `var(--series-${(modelIndex.get(model) ?? 0) % SERIES + 1})`;

/* ---------- usage chart: ONE chart per account, a line per balance ---------- */
const CHART = { height: 136, padL: 30, padR: 6, padT: 8, padB: 18, dayMs: 24 * 3600e3 };
const fmtTick = (ms, span) => new Date(ms).toLocaleTimeString([], span > 26 * 3600e3 ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
const SVG_NS = "http://www.w3.org/2000/svg";

/** Readings of one balance as [time ms, fraction left], oldest first. A reading holds its level until now, so even a single one draws a line. */
function linePoints(raw) {
	const now = Date.now();
	const pts = [];
	for (const p of raw ?? []) if (Array.isArray(p) && p.length === 2 && p[1] >= 0) pts.push([p[0], Math.min(1, p[1])]);
	pts.sort((x, y) => x[0] - y[0]);
	if (pts.length && pts[pts.length - 1][0] < now - 1000) pts.push([now, pts[pts.length - 1][1]]);
	return pts;
}

function chartSeries(a) {
	const list = balancesOf(a);
	const perModel = new Map(), seenLabel = new Map();
	const out = [];
	for (const b of list) {
		const pts = linePoints(state.data.history[`${a.key}|${b.id}`]);
		if (!pts.length) continue;
		const nth = perModel.get(b.model) ?? 0;
		perModel.set(b.model, nth + 1);
		let label = list.length > 1 ? `${b.model} · ${planLabel(b.planName)}` : b.model;
		const seen = seenLabel.get(label) ?? 0;
		seenLabel.set(label, seen + 1);
		if (seen) label += ` (${seen + 1})`;
		out.push({ pts, color: seriesColor(b.model), dash: nth % DASHES.length, label });
	}
	return out;
}

/** Time range for the selected range: "day" = the last 24 h, "week" = 7 days; falls back to whatever history exists. */
function chartDomain(series) {
	const now = Date.now();
	const firstWithin = (ms) => {
		let t = Infinity;
		for (const s of series) for (const p of s.pts) if (p[0] >= now - ms && p[0] < t) t = p[0];
		return t;
	};
	let t0 = firstWithin(state.range === "week" ? 7 * CHART.dayMs : CHART.dayMs);
	if (!Number.isFinite(t0)) t0 = firstWithin(7 * CHART.dayMs);
	if (!Number.isFinite(t0)) t0 = Math.min(...series.flatMap((s) => s.pts).map((p) => p[0]));
	const t1 = Math.max(now, ...series.flatMap((s) => s.pts).map((p) => p[0]));
	if (t1 - t0 < 10 * 60e3) t0 = t1 - 10 * 60e3;
	return { t0, t1 };
}

/** The chart as an SVG drawn at `width` px (0 to 100 % left, grid at 100/50/0, three time ticks, five across a week). */
function chartSvg(a, width) {
	const series = chartSeries(a);
	const { t0, t1 } = chartDomain(series);
	const { height: H, padL, padR, padT, padB } = CHART;
	const plotW = width - padL - padR, plotH = H - padT - padB;
	const x = (t) => padL + ((t - t0) / (t1 - t0)) * plotW;
	const y = (f) => padT + (1 - f) * plotH;
	const grid = [1, 0.5, 0].map((f) => {
		const gy = Math.round(y(f)) + 0.5;
		return `<line x1="${padL}" x2="${width - padR}" y1="${gy}" y2="${gy}" style="stroke:var(--line)"/><text x="${padL - 6}" y="${y(f)}" dy=".32em" text-anchor="end">${f * 100}</text>`;
	}).join("");
	let ticks;
	if (t1 - t0 > 26 * 3600e3) {
		// Week view: a faint line at each local midnight, labelled with the day it starts.
		const days = [];
		const d = new Date(t0);
		d.setHours(24, 0, 0, 0);
		for (; d.getTime() < t1; d.setDate(d.getDate() + 1)) days.push(d.getTime());
		ticks = days.map((t) => {
			const tx = x(t).toFixed(1);
			const label = x(t) < width - padR - 14 ? `<text x="${tx}" y="${H - 4}" text-anchor="start" dx="3">${esc(new Date(t).toLocaleDateString([], { weekday: "short" }))}</text>` : "";
			return `<line x1="${tx}" x2="${tx}" y1="${padT}" y2="${H - padB}" style="stroke:var(--line)"/>${label}`;
		}).join("");
	} else {
		const anchors = ["start", "middle", "end"];
		ticks = [0, 1, 2].map((i) => {
			const t = t0 + ((t1 - t0) * i) / 2;
			return `<text x="${x(t).toFixed(1)}" y="${H - 4}" text-anchor="${anchors[i]}">${esc(fmtTick(t, t1 - t0))}</text>`;
		}).join("");
	}
	const lines = series.map((s) => {
		const i = s.pts.findIndex((p) => p[0] >= t0);
		if (i < 0) return "";
		// Start at the reading before the window so the line reaches the left edge.
		const pts = i > 0 ? [[t0, s.pts[i - 1][1]], ...s.pts.slice(i)] : s.pts.slice(i);
		const d = pts.map((p, n) => `${n ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
		const last = pts[pts.length - 1];
		return `<path d="${d}" fill="none" style="stroke:${s.color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/><circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="2.5" style="fill:${s.color}"/>`;
	}).join("");
	return `<svg viewBox="0 0 ${width} ${H}" width="${width}" height="${H}" role="img" tabindex="0" aria-label="Quota left over time, one line per balance. Focus the chart and use the arrow keys to read values.">${grid}${ticks}${lines}</svg>`;
}

function chartSection(a) {
	const series = chartSeries(a);
	if (!series.length) {
		return `<section class="sec"><h3 class="sec-title overline">Usage</h3><div class="chart-empty">No readings yet.</div></section>`;
	}
	const legend = series.map((s) => `<li><i class="swatch" style="--c:${s.color}"${s.dash ? ` data-dash="${DASHES.indexOf(s.dash)}"` : ""}></i>${esc(s.label)}</li>`).join("");
	const seg = `<div class="seg" role="group" aria-label="Chart range">
<button class="seg-btn" type="button" data-range="day" aria-pressed="${state.range === "day"}">Today</button>
<button class="seg-btn" type="button" data-range="week" aria-pressed="${state.range === "week"}">7 days</button>
</div>`;
	return `<section class="sec"><div class="chart-head"><h3 class="sec-title overline">Usage</h3>${seg}</div><div class="chart" data-chart="${esc(a.key)}"></div><ul class="legend">${legend}</ul></section>`;
}

/** Draw (or redraw at a new width) every visible chart. Charts are drawn after mounting because they need their pixel width. */
function fitCharts(force = false) {
	for (const el of document.querySelectorAll(".chart[data-chart]")) {
		const w = el.clientWidth;
		const a = state.data?.accounts.find((x) => x.key === el.dataset.chart);
		if (!w || !a || (!force && el.dataset.w === String(w))) continue;
		el.dataset.w = String(w);
		el.dataset.range = state.range;
		el.innerHTML = chartSvg(a, w);
		mountCursor(el, a, w);
	}
}

/* ---------- chart readout: a guide line + values at one point ---------- */
/** What fraction a series was holding at time t: the last reading before t (or the first, for t before the series starts). */
const valueAt = (pts, t) => {
	let v = pts[0]?.[1] ?? 0;
	for (const p of pts) { if (p[0] > t) break; v = p[1]; }
	return v;
};

/** Build the (hidden) readout group inside the chart and wire its mouse and keyboard events once per element. */
function mountCursor(el, a, w) {
	const svg = el.querySelector("svg");
	if (!svg) return;
	const series = chartSeries(a);
	const { t0, t1 } = chartDomain(series);
	const times = [...new Set(series.flatMap((s) => s.pts.map((p) => p[0])))].filter((t) => t >= t0 && t <= t1).sort((x, y) => x - y);
	if (!times.length) return;
	const g = document.createElementNS(SVG_NS, "g");
	g.setAttribute("class", "chart-cursor");
	g.setAttribute("visibility", "hidden");
	svg.appendChild(g);
	el.__cursor = { g, times, series, t0, t1, w };
	if (el.dataset.t) showCursor(el, Number(el.dataset.t)); // redrawn charts keep their readout
	if (el.__chartEvents) return;
	el.__chartEvents = true;
	const plotX = (e) => {
		const r = el.getBoundingClientRect();
		return Math.max(CHART.padL, Math.min(w - CHART.padR, e.clientX - r.left));
	};
	el.addEventListener("mousemove", (e) => {
		const c = el.__cursor;
		if (!c) return;
		const px = plotX(e);
		showCursor(el, c.t0 + ((px - CHART.padL) / (c.w - CHART.padL - CHART.padR)) * (c.t1 - c.t0));
	});
	el.addEventListener("mouseleave", () => hideCursor(el));
	el.addEventListener("focusin", () => {
		const c = el.__cursor;
		if (c && !el.dataset.t) showCursor(el, c.times[c.times.length - 1]);
	});
	el.addEventListener("focusout", () => hideCursor(el));
	el.addEventListener("keydown", (e) => {
		const c = el.__cursor;
		if (!c) return;
		const cur = el.dataset.t ? Math.max(0, c.times.findIndex((t) => t >= Number(el.dataset.t))) : c.times.length - 1;
		const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
		if (step != null) {
			e.preventDefault();
			showCursor(el, c.times[Math.max(0, Math.min(c.times.length - 1, cur + step))]);
		} else if (e.key === "Home" || e.key === "End") {
			e.preventDefault();
			showCursor(el, c.times[e.key === "Home" ? 0 : c.times.length - 1]);
		} else if (e.key === "Escape") hideCursor(el);
	});
}

/** Show the guide line at time t (snapped to the nearest reading) with the time and % left of every line there. */
function showCursor(el, t) {
	const c = el.__cursor;
	if (!c) return;
	let best = c.times[0];
	for (const x of c.times) if (Math.abs(x - t) < Math.abs(best - t)) best = x;
	t = best;
	el.dataset.t = String(t);
	const { padL, padR, padT, padB, height: H } = CHART;
	const x = padL + ((t - c.t0) / (c.t1 - c.t0)) * (c.w - padL - padR);
	const vals = c.series.map((s) => ({ label: s.label, color: s.color, f: valueAt(s.pts, t) }));
	const BOX_W = 148, LINE_H = 13;
	const h = 16 + vals.length * LINE_H;
	const flip = x + 8 + BOX_W > c.w - padR;
	const bx = (flip ? x - 8 - BOX_W : x + 8).toFixed(1);
	const by = padT + 1;
	c.g.innerHTML = `<line class="chart-cursor-line" x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${padT}" y2="${H - padB}"/>
<rect class="chart-cursor-box" x="${bx}" y="${by}" width="${BOX_W}" height="${h}" rx="5"/>
<text class="chart-cursor-time" x="${Number(bx) + 8}" y="${by + 11}">${esc(fmtTick(t, c.t1 - c.t0))}</text>
${vals.map((v, i) => `<text class="chart-cursor-label" x="${Number(bx) + 8}" y="${by + 24 + i * LINE_H}"><tspan>${esc(v.label.length > 18 ? v.label.slice(0, 17) + "…" : v.label)}</tspan><tspan dx="4" style="fill:${v.color}">${pct(v.f)}</tspan></text>`).join("")}`;
	c.g.setAttribute("visibility", "visible");
}

function hideCursor(el) {
	delete el.dataset.t;
	el.__cursor?.g.setAttribute("visibility", "hidden");
}

/* ---------- accounts tab: HTML per section ---------- */
/** Burn-rate forecast for one balance, or null when there is too little data. */
const forecastOf = (a, b) => window.zcaForecast?.forecast(state.data?.history?.[`${a.key}|${b.id}`], b) ?? null;
const isToday = (ms) => new Date(ms).toDateString() === new Date().toDateString();
/** A time (ms): just the clock when it is today, else the date too. */
const fmtWhen = (ms) => (isToday(ms) ? fmtClock(ms / 1000) : fmtDate(ms / 1000));
/**
 * Tokens of an account's one-time grants that would expire unused at the
 * current pace, summed over its at-risk balances (0 when none). Running out
 * early is fine: using a grant up before it ends is the goal. Daily plans
 * never count, they refill every day.
 */
function expiringTokens(a) {
	let sum = 0;
	for (const b of balancesOf(a)) {
		const f = forecastOf(a, b);
		if (f?.atRisk) sum += f.leftAtEnd;
	}
	return sum;
}
/** The forecast sentence under one balance: [text, warn?]. */
function forecastText(f) {
	if (f.oneTime && f.leftAtEnd !== undefined) {
		if (f.empty) return ["All used", false];
		if (f.atRisk) {
			const when = isToday(f.endsAt) ? `at ${fmtClock(f.endsAt / 1000)}` : `on ${fmtDate(f.endsAt / 1000)}`;
			const now = f.ratePerHour > 0 ? `now ~${fmtUnits(f.ratePerHour)}/h` : "no use in the last 3 hours";
			return [`~${fmtUnits(f.leftAtEnd)} will expire unused ${when}. Needs ~${fmtUnits(f.needPerHour)}/h to use it all, ${now}.`, true];
		}
		return [f.beforeReset ? `On pace: all used by ~${fmtWhen(f.runsOutAt)}` : "On pace to use it all before it expires", false];
	}
	if (f.empty) return ["Already empty", false];
	if (f.beforeReset) return [`At this pace: empty around ${fmtWhen(f.runsOutAt)}`, false];
	if (!f.oneTime) return ["Lasts until the refill", false];
	return [f.runsOutAt ? `At this pace: empty around ${fmtWhen(f.runsOutAt)}` : "No use in the last 3 hours", false];
}
/** The tiny warning in the collapsed row. */
function expiringHint(a) {
	const t = expiringTokens(a);
	return t ? `~${fmtUnits(t)} expire unused` : "";
}

function summaryHtml() {
	if (!state.data) return `<div class="empty">${state.offline ? "Can't reach the app. Close it and open it again." : "Loading…"}</div>`;
	const { accounts, models, ready, low, nextRefill } = summaryData();
	const tally = [];
	if (ready) tally.push(`<b class="st-ok">${ready} ready</b>`);
	if (low) tally.push(`<b class="st-warn">${low} low</b>`);
	if (!tally.length) tally.push(accounts.length ? `<b class="st-mute">none ready</b>` : "no accounts yet");
	const tiles = models.length
		? `<div class="tiles">${models.map((m) => `<div class="tile"><div class="tile-model">${esc(m.model)}</div><div class="tile-value"><span class="num" data-slot="tile:${esc(m.model)}">${fmtUnits(m.remaining)}</span><small>left</small></div></div>`).join("")}</div>`
		: `<div class="summary-foot">No plan quota yet.</div>`;
	const refill = nextRefill ? `<div class="summary-foot">Refill in <span data-in="${nextRefill}">${fmtIn(nextRefill)}</span> · ${fmtClock(nextRefill + 1)}</div>` : "";
	return `<div class="summary-head"><span class="overline">All accounts</span><span class="summary-meta">${tally.join(" · ")}</span></div>${tiles}${refill}`;
}

function barsHtml(a) {
	const problem = accountProblem(a);
	if (problem) return `<span class="bars"><span class="row-note">${esc(problem[0])}</span></span>`;
	const bars = mergedBalances(a).map((m) => {
		const f = frac(m);
		const slot = `mini:${esc(m.model)}`;
		return `<span class="mini"><span class="mini-model">${esc(m.model)}</span>${barHtml(f, slot)}<span class="mini-val"><span class="num" data-slot="${slot}">${pct(f)}</span> left</span></span>`;
	}).join("");
	return `<span class="bars">${bars}</span>`;
}

/** On the account the "Use first" order puts on top, whatever the list is sorted by. */
const NEXT_UP_REASON = "use this account next, it heads the Use first order";
const NEXT_UP_TAG = `<span class="tag tag-next" title="${NEXT_UP_REASON}">Next up<span class="sr-only">: ${NEXT_UP_REASON}</span></span>`;

/** "T3 off · back 3:05 PM" while an account sits out its used-up wait: it was
 * disconnected from T3 Code on its own and reconnects when the wait ends. */
function t3OffTag(a) {
	if (a.t3?.connected || !a.autoOff) return "";
	return `<span class="tag tag-off" title="Its quota is used up, so it was disconnected from T3 Code. It reconnects on its own when the quota returns.">T3 off · back ${fmtWhen(a.autoOff)}</span>`;
}

/** A collapsed row is one real <button>; the details below it only exist while it is open. */
function rowHtml(a) {
	const open = state.expanded.has(a.key);
	const name = accountName(a);
	const orig = originalName(a);
	const bodyId = `acct-body-${domId(a.key)}`;
	const hint = accountProblem(a) ? "" : expiringHint(a);
	return `<section class="acct${open ? " is-open" : ""}" data-acct="${esc(a.key)}">
<button class="row" type="button" data-key="${esc(a.key)}" aria-expanded="${open}" aria-controls="${bodyId}">
<span class="avatar${a.user?.id ? "" : " is-off"}" data-c="${avatarColor(a)}" aria-hidden="true">${initial(name)}</span>
<span class="row-main">
<span class="row-head"><span class="row-name"><span${a.label ? ` title="${esc(orig)}"` : ""}>${esc(name)}</span>${a.key === nextUpKey ? NEXT_UP_TAG : ""}${usedHtml(a)}</span>${statusHtml(accountStatus(a))}${t3OffTag(a)}${hint ? `<span class="row-hint">${esc(hint)}</span>` : ""}</span>
${barsHtml(a)}
</span>
<span class="chev" aria-hidden="true">${ICON_CHEV}</span>
</button>
<div class="body zca-expand${open ? " zca-open" : ""}" id="${bodyId}"><div class="body-in"><div class="body-pad">${open ? detailsHtml(a) : ""}</div></div></div>
</section>`;
}

function balancesSection(a) {
	const list = balancesOf(a);
	const ofModel = new Map();
	for (const b of list) ofModel.set(b.model, (ofModel.get(b.model) ?? 0) + 1);
	const seen = new Set();
	const nthOf = new Map(); // occurrence index per model, so same-model balances get distinct value slots
	const rows = list.map((b) => {
		const f = frac(b);
		const recurring = b.period !== "one_time" && b.periodEnd;
		const when = recurring ? `refills in <span data-in="${b.periodEnd}">${fmtIn(b.periodEnd)}</span> · ${fmtClock(b.periodEnd + 1)}` : b.expiresAt ? `expires ${fmtDate(b.expiresAt)}` : "no expiry";
		const first = ofModel.get(b.model) > 1 && !seen.has(b.model) && seen.add(b.model);
		const period = b.period === "one_time" ? "one-time" : b.period || "one-time";
		const fc = forecastOf(a, b);
		const [fcText, fcWarn] = fc ? forecastText(fc) : ["", false];
		const forecastHtml = fcText ? `<div class="bal-forecast${fcWarn ? " is-low" : ""}">${esc(fcText)}</div>` : "";
		const nth = nthOf.get(b.model) ?? 0;
		nthOf.set(b.model, nth + 1);
		const slot = `bal:${esc(b.model)}#${nth}`;
		return `<div class="bal">
<div class="bal-head"><span class="bal-model">${esc(b.model)}</span><span class="tag">${esc(planLabel(b.planName))}</span><span class="tag">${esc(period)}</span>${first ? `<span class="tag">used first</span>` : ""}<span class="bal-pct"><span class="num" data-slot="${slot}">${pct1(f)}</span><small>left</small></span></div>
${barHtml(f, slot)}
<div class="bal-meta"><span title="${fmtInt(b.remaining)} of ${fmtInt(b.total)} tokens"><span class="num" data-slot="${slot}:rem">${fmtUnits(b.remaining)}</span> of <span class="num" data-slot="${slot}:tot">${fmtUnits(b.total)}</span> tokens left</span><span>${when}</span></div>
${forecastHtml}
</div>`;
	}).join("");
	return `<section class="sec"><h3 class="sec-title overline">Balances</h3>${rows}</section>`;
}

/** The expanded view's own header: the full name (nickname + original) and the rename button, or the rename editor. */
function acctHeadHtml(a) {
	const name = accountName(a);
	const orig = originalName(a);
	if (state.renaming === a.key) {
		return `<div class="acct-head is-renaming">
<input class="rename-input" type="text" maxlength="40" value="${esc(a.label ?? "")}" placeholder="${esc(orig)}" aria-label="Nickname for ${esc(orig)}">
<span class="rename-hint">Enter saves · Esc cancels · clear to remove</span>
</div>`;
	}
	return `<div class="acct-head">
<span class="acct-head-name"${a.label ? ` title="${esc(orig)}"` : ""}>${esc(name)}</span>
${a.label ? `<span class="acct-head-orig">${esc(orig)}</span>` : ""}
<button class="btn btn-icon btn-rename" type="button" data-rename="${esc(a.key)}" title="Rename" aria-label="Rename ${esc(name)}"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg></button>
</div>`;
}

/** Expanded part of a row: what the collapsed view leaves out. */
function detailsHtml(a) {
	const problem = accountProblem(a);
	if (problem) {
		return `<div class="sec">${acctHeadHtml(a)}<p class="note">${problem[1]}</p>${a.duplicateOf ? `<code class="path">${esc(a.tree)}</code>` : ""}</div>${actionsHtml(a)}`;
	}
	return [acctHeadHtml(a), balancesSection(a), chartSection(a), factsHtml(a), actionsHtml(a)].join("");
}

function factsHtml(a) {
	const plans = [...new Set((a.plans ?? []).filter((p) => p.endsAt).map((p) => `${esc(planLabel(p.name))} ${p.endsAt * 1000 < Date.now() ? "ended" : "ends"} ${fmtDate(p.endsAt)}`))];
	const rows = [];
	if (plans.length) rows.push(`<dt>Plans</dt><dd>${plans.join("<br>")}</dd>`);
	if (a.user?.id && !a.duplicateOf && a.error !== "signed_out" && a.error !== "not_signed_in") rows.push(`<dt>T3 Code</dt><dd>${esc(t3Text(a))}</dd>`);
	return rows.length ? `<dl class="facts sec">${rows.join("")}</dl>` : "";
}

function actionsHtml(a) {
	const primary = t3Button(a), remove = removeButton(a);
	if (!primary && !remove) return "";
	return `<div class="actions sec">${remove}<span class="spacer"></span>${primary}</div>`;
}

/** Open/close one account row: content is filled before the grid-rows
 * expansion and cleared only after the collapse has finished. */
function setExpanded(key, open) {
	const a = state.data?.accounts.find((x) => x.key === key);
	if (!a) return;
	if (open) state.expanded.add(key);
	else state.expanded.delete(key);
	const sec = [...$("acct-list").children].find((el) => el.dataset.acct === key);
	rowCache.set(key, rowHtml(a)); // the DOM below now matches it
	if (!sec) return;
	const body = sec.querySelector(".body");
	sec.classList.toggle("is-open", open);
	sec.querySelector(".row").setAttribute("aria-expanded", String(open));
	const pad = body.querySelector(".body-pad");
	if (open) {
		pad.innerHTML = detailsHtml(a);
		afterMount(body);
		zcaMotion.expand(body, true);
		fitCharts();
	} else {
		zcaMotion.expand(body, false).then(() => {
			if (!state.expanded.has(key)) pad.innerHTML = "";
		});
	}
}

/** Re-render one row in place (its HTML changed without a data reload: rename editor, etc.). */
function refreshRow(key) {
	const a = state.data?.accounts.find((x) => x.key === key);
	if (!a) return;
	const html = rowHtml(a);
	rowCache.set(key, html);
	const sec = [...$("acct-list").children].find((el) => el.dataset.acct === key);
	if (!sec) return;
	const fresh = nodeFrom(html);
	sec.replaceWith(fresh);
	afterMount(fresh);
}

/* ---------- connect tab ---------- */
function connectCardHtml(a) {
	const name = accountName(a), c = state.data.connect ?? {};
	const fields = [
		["Name", `ZCode · ${name}`],
		["Executable", c.executable],
		["Argument", c.bridge],
		["Variable", "ZCODE_BIN"],
		["Value", c.zcodeBin],
		["Variable", "ZCODE_HOME"],
		["Value", a.tree],
	];
	const manual = fields.map(([label, value]) => `<div class="field"><span class="field-label">${esc(label)}</span><code>${esc(value)}</code><button class="btn" type="button" data-copy="${esc(value)}">Copy</button></div>`).join("");
	return `<section class="card" data-acct="${esc(a.key)}">
<div class="conn-head"><span class="avatar avatar-lg" data-c="${avatarColor(a)}" aria-hidden="true">${initial(name)}</span><div class="conn-who"><div class="conn-name"><span${a.label ? ` title="${esc(originalName(a))}"` : ""}>${esc(name)}</span></div><div class="conn-mail" title="${esc(a.user?.email || "")}">${esc(a.user?.email || "")}</div></div>${statusHtml(accountStatus(a))}</div>
<div class="conn-t3"><span class="conn-t3-text">${esc(t3Text(a))}</span>${t3Button(a)}</div>
<details><summary>Setup values</summary><div class="fields">${manual}</div></details>
</section>`;
}

/* ---------- "ZCode · Auto": one provider that picks the account per chat ---------- */
/** One line of the switch log, newest first: [time, text]. */
function autoLogText(e) {
	const when = fmtWhen(e.t);
	if (e.event === "pick") return [when, `New chat on ${e.acct ? nameOf(e.acct) : e.name}`];
	if (e.event === "used-up") return [when, `${e.acct ? nameOf(e.acct) : e.name} used up. ${e.next ? `Next chats go to ${nameOf(e.next)}` : "No other account left"}`];
	if (e.event === "t3-out") return [when, `${e.acct ? nameOf(e.acct) : e.name ?? "?"} used up: disconnected from T3 Code`];
	if (e.event === "t3-in") return [when, `${e.acct ? nameOf(e.acct) : e.name ?? "?"} is back: connected to T3 Code again`];
	if (e.event === "none") return [when, "No account could take a new chat"];
	return [when, "Couldn't start"];
}
function autoCardHtml() {
	const auto = state.data.auto ?? { connected: false };
	const status = auto.connected ? `Connected${auto.enabled === false ? " (off in T3 Code)" : ""}` : "Not in T3 Code";
	const btn = auto.connected
		? `<button class="btn" type="button" data-act="auto-disconnect"><span class="btn-label">Disconnect</span></button>`
		: `<button class="btn btn-primary" type="button" data-act="auto-connect"><span class="btn-label">Connect to T3 Code</span></button>`;
	const log = (auto.log ?? []).map(autoLogText);
	const logHtml = log.length
		? `<details data-auto-log${state.autoLogOpen ? " open" : ""}><summary>Recent switches</summary><ul class="auto-log">${log.map(([t, text]) => `<li><span class="auto-log-t">${esc(t)}</span>${esc(text)}</li>`).join("")}</ul></details>`
		: "";
	return `<section class="card auto-card">
<div class="conn-head"><span class="avatar avatar-lg auto-avatar" aria-hidden="true">A</span><div class="conn-who"><div class="conn-name"><span>ZCode · Auto</span></div><div class="conn-mail">Each new chat runs on the "Next up" account. When one runs out, the next message moves on. A used-up account also leaves T3 Code until it refills, and comes back on its own.</div></div></div>
<div class="conn-t3"><span class="conn-t3-text">${esc(status)}</span>${btn}</div>
${logHtml}
</section>`;
}

/* ---------- DOM patching ---------- */
const nodeFrom = (html) => { const t = document.createElement("template"); t.innerHTML = html; return t.content.firstElementChild; };
/** innerHTML, but only when the HTML really changed. */
function patch(el, html) {
	if (el.__html === html) return;
	el.innerHTML = html;
	el.__html = html;
}
/** One child element per item (matched by `key` → data-acct), in order; an item whose HTML didn't change keeps its element. */
function patchList(list, items, htmlOf, cache) {
	const keys = new Set(items.map((x) => x.key));
	for (const el of [...list.children]) {
		if (!keys.has(el.dataset.acct)) { cache.delete(el.dataset.acct); el.remove(); }
	}
	let prev = null;
	for (const item of items) {
		const html = htmlOf(item);
		let el = [...list.children].find((x) => x.dataset.acct === item.key);
		if (!el || cache.get(item.key) !== html) {
			const fresh = nodeFrom(html);
			if (el) el.replaceWith(fresh);
			el = fresh;
			cache.set(item.key, html);
		}
		const before = prev ? prev.nextElementSibling : list.firstElementChild;
		if (before !== el) list.insertBefore(el, before);
		prev = el;
	}
}
const loadingHtml = () => `<div class="empty">${state.offline ? "Can't reach the app. Close it and open it again." : "Loading…"}</div>`;

/* ---------- value animations (#3): bars and figures from their last render ---------- */
/**
 * Last rendered fraction/figure per value slot: "acct|mini:MODEL",
 * "acct|bal:MODEL#0" (+ ":rem"/":tot" for the token counts), "tile:MODEL".
 * Keyed DOM patching rebuilds a row whenever its HTML changed, exactly when a
 * value changed; the slot map is what lets the fresh markup animate from the
 * OLD value instead of snapping (bars fill from 0 only on the first render).
 */
const lastVals = new Map();
const slotKey = (el) => {
	const s = el.dataset.slot;
	if (!s) return null;
	const acct = el.closest("[data-acct]");
	return acct ? acct.dataset.acct + "|" + s : s;
};
/** Animate every quota bar and figure inside `root` from its last rendered
 * value, then record the new values. Safe to call repeatedly: unchanged
 * values resolve to no-ops. */
function animateValues(root) {
	if (!root) return;
	const found = new Map();
	for (const el of root.querySelectorAll("[data-slot]")) {
		const k = slotKey(el);
		if (!k) continue;
		const rec = found.get(k) ?? {};
		if (el.matches(".bar > i")) rec.fill = el;
		else rec.num = el;
		found.set(k, rec);
	}
	for (const [k, rec] of found) {
		const prev = lastVals.get(k);
		// read the fresh figure BEFORE setNumber rebuilds the span's contents
		const numText = rec.num?.textContent;
		const fracNow = rec.fill ? Number(rec.fill.dataset.frac) : prev?.frac;
		if (rec.fill) zcaMotion.setBar(rec.fill, Number(rec.fill.dataset.frac), prev ? prev.frac : 0);
		if (rec.num) zcaMotion.setNumber(rec.num, numText, prev?.num ?? null);
		lastVals.set(k, { frac: fracNow, num: numText ?? prev?.num });
	}
}
/** After (re)mounting markup: animate the values and reserve the spinner→check
 * icon slot of every action button so its width never jumps. */
function afterMount(root) {
	animateValues(root);
	for (const btn of root.querySelectorAll("[data-act='connect'], [data-act='disconnect'], [data-act='auto-connect'], [data-act='auto-disconnect']")) {
		zcaMotion.buttonState(btn, "idle");
	}
}

/* ---------- render ---------- */
const rowCache = new Map(), connectCache = new Map();
function renderSummary() {
	patch($("summary"), summaryHtml());
	animateValues($("summary"));
}
let firstListRender = true;
function renderAccounts() {
	if (!state.data) { rowCache.clear(); $("acct-list").innerHTML = loadingHtml(); return; }
	const keys = new Set(state.data.accounts.map((a) => a.key));
	for (const key of [...state.expanded]) if (!keys.has(key)) state.expanded.delete(key);
	if (!state.data.accounts.length) {
		// Fresh app: nothing signed in yet, so point straight at the add tab.
		rowCache.clear();
		$("acct-list").innerHTML = `<div class="empty">No accounts yet.<div class="btn-row"><button class="btn btn-primary" type="button" data-goto="add">Add account</button></div></div>`;
		return;
	}
	patchList($("acct-list"), sortedAccounts(), rowHtml, rowCache);
	fitCharts();
	afterMount($("acct-list"));
	if (firstListRender) {
		// First load only: the rows rise in with a ≤ 40 ms stagger (≤ 6 rows);
		// refreshes, sorts and filters never re-run it.
		firstListRender = false;
		if (!zcaMotion.isStatic()) {
			const rows = [...$("acct-list").children];
			for (const r of rows) r.classList.add("m-enter");
			zcaMotion.stagger(rows).then(() => {
				for (const r of rows) if (r.isConnected) r.classList.remove("m-enter");
			});
		}
	}
}
function renderConnect() {
	if (!state.data) { connectCache.clear(); patch($("auto-card"), ""); $("connect-list").innerHTML = loadingHtml(); return; }
	const autoHtml = autoCardHtml();
	if ($("auto-card").__html !== autoHtml) {
		patch($("auto-card"), autoHtml);
		afterMount($("auto-card"));
	}
	const items = state.data.accounts.filter((a) => a.user?.id && !a.duplicateOf);
	if (!items.length) { connectCache.clear(); $("connect-list").innerHTML = `<div class="empty">Nothing to connect yet.</div>`; return; }
	patchList($("connect-list"), items, connectCardHtml, connectCache);
	afterMount($("connect-list"));
}
/** "updated 3 min ago" and every relative time, without touching the rest. */
function tick() {
	$("updated").textContent = state.offline ? "app stopped, open it again" : state.data ? "updated " + ago(state.data.at) : "loading…";
	for (const el of document.querySelectorAll("[data-in]")) el.textContent = fmtIn(Number(el.dataset.in));
}
function renderAll() { renderSummary(); renderAccounts(); renderConnect(); tick(); }

/**
 * The server refreshes on its own (every "Refresh every" in Settings) and says
 * when the next one is due (nextAt). The page reads again just after that; a
 * read that lands during a refresh waits for it on the server.
 */
let loadTimer = null;
async function load(force) {
	clearTimeout(loadTimer);
	const ic = $("refresh").querySelector("svg");
	$("refresh").disabled = true;
	state.loading = true;
	zcaMotion.spin(ic, true); // spins through manual and scheduled reads alike
	try {
		state.data = await api("/api/accounts" + (force ? "?refresh=1" : ""));
		state.offline = false;
		indexModels(state.data.accounts);
	} catch {
		state.offline = true;
	}
	renderAll();
	fitCharts(true); // the lines end at "now": redraw on every fresh answer
	$("refresh").disabled = false;
	state.loading = false;
	zcaMotion.spin(ic, false); // finishes the current turn, leaves no transform
	const due = state.data?.nextAt ? state.data.nextAt - Date.now() + 1500 : 60_000;
	loadTimer = setTimeout(() => load(false), Math.min(Math.max(due, 5_000), 15 * 60_000));
}

/* ---------- events ---------- */
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function runAction(btn) {
	const { act, key } = btn.dataset;
	if (act === "remove" && !btn.dataset.armed) {
		// Two-step confirm: the first click arms the button for a few seconds.
		btn.dataset.armed = "1";
		btn.textContent = "Confirm remove";
		setTimeout(() => { if (btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = "Remove"; } }, 4000);
		return;
	}
	const a = state.data?.accounts.find((x) => x.key === key);
	if (["connect", "disconnect", "auto-connect", "auto-disconnect"].includes(act)) {
		// Spinner on the button; a successful connect morphs it into a check
		// and only then the row/T3 status updates.
		const auto = act.startsWith("auto-");
		const connecting = act.endsWith("connect") && !act.endsWith("disconnect");
		const who = auto ? "ZCode · Auto" : `ZCode · ${accountName(a)}`;
		btn.disabled = true;
		zcaMotion.buttonState(btn, "loading");
		const label = btn.querySelector(".btn-label");
		label.textContent = connecting ? "Connecting…" : "Disconnecting…";
		const url = auto ? `/api/auto/${connecting ? "connect" : "disconnect"}` : `/api/${act}?key=${encodeURIComponent(key)}`;
		const r = await api(url, { method: "POST" }).catch((err) => ({ error: String(err) }));
		if (r.error) {
			zcaMotion.toast(r.error, { kind: "error" });
			zcaMotion.buttonState(btn, "idle");
			label.textContent = connecting ? "Connect to T3 Code" : "Disconnect";
			btn.disabled = false;
			return;
		}
		if (connecting) {
			await zcaMotion.spinnerToCheck(btn); // loading → check morph → idle
			zcaMotion.toast(`Connected to T3 Code as ${who}`, { kind: "success" });
		} else {
			await pause(600); // the spinner stays long enough to register
			zcaMotion.toast(`Disconnected ${auto ? who : accountName(a)} from T3 Code`, { kind: "info" });
		}
		if (auto) {
			await load(true);
			// The card was rebuilt with the other button: keep keyboard focus on it.
			$("auto-card").querySelector("[data-act^='auto-']")?.focus();
			return;
		}
	} else if (act === "remove") {
		btn.disabled = true;
		btn.textContent = "Removing…";
		const r = await api(`/api/${act}?key=${encodeURIComponent(key)}`, { method: "POST" }).catch((err) => ({ error: String(err) }));
		if (r.error) {
			zcaMotion.toast(r.error, { kind: "error" });
			delete btn.dataset.armed;
			btn.disabled = false;
			btn.textContent = "Remove";
			return;
		}
		zcaMotion.toast(`Removed ${accountName(a)}`, { kind: "success" });
		const sec = btn.closest(".acct");
		if (sec?.isConnected) await zcaMotion.dissolve(sec); // collapse + blur + fade first
		sec?.remove();
	} else {
		return;
	}
	rowCache.delete(key); connectCache.delete(key); // rebuild that row even if the data looks the same
	await load(true);
}

// "toggle" doesn't bubble: listen in the capture phase.
document.addEventListener("toggle", (e) => { if (e.target.matches?.("[data-auto-log]")) state.autoLogOpen = e.target.open; }, true);

document.addEventListener("click", (e) => {
	const copy = e.target.closest("[data-copy]");
	if (copy) return copyText(copy.dataset.copy, copy, "Copy");
	const jump = e.target.closest("[data-goto]");
	if (jump) return showTab(jump.dataset.goto);
	const seg = e.target.closest("[data-range]");
	if (seg && seg.getAttribute("aria-pressed") !== "true") {
		state.range = seg.dataset.range;
		try { localStorage.setItem("chartRange", state.range); } catch {}
		renderAccounts(); // fresh row HTML carries the new aria-pressed; charts redraw at the new range
		return;
	}
	const rename = e.target.closest("[data-rename]");
	if (rename) return startRename(rename.dataset.rename);
	const btn = e.target.closest("[data-act]");
	if (btn) return btn.disabled ? undefined : runAction(btn);
	const row = e.target.closest(".row[data-key]");
	if (row) setExpanded(row.dataset.key, row.getAttribute("aria-expanded") !== "true");
});

/* ---------- nicknames ---------- */
/** Open the inline nickname editor for one account and focus its input. */
function startRename(key) {
	if (!state.data?.accounts.some((x) => x.key === key)) return;
	state.renaming = key;
	refreshRow(key);
	const input = $("acct-body-" + domId(key))?.querySelector(".rename-input");
	if (input) {
		input.focus();
		if (input.value) input.select();
	}
}

function cancelRename(key) {
	state.renaming = null;
	refreshRow(key);
	$("acct-body-" + domId(key))?.querySelector("[data-rename]")?.focus();
}

/** Save the nickname (an empty value clears it); errors go through the same toast as every other action. */
async function saveRename(key, raw) {
	state.renaming = null;
	const r = await api(`/api/label?key=${encodeURIComponent(key)}&name=${encodeURIComponent(raw)}`, { method: "POST" }).catch((err) => ({ error: String(err) }));
	if (r.error) zcaMotion.toast(r.error, { kind: "error" });
	else zcaMotion.toast(raw ? "Nickname saved" : "Nickname cleared", { kind: "success" });
	rowCache.delete(key);
	await load(false);
}

/* The rename editor's keys: Enter saves, Esc cancels, blur saves. Both key handlers close the
editor first, so the blur that removing the input may fire never saves a second time. */
document.addEventListener("keydown", (e) => {
	if (!e.target.matches?.(".rename-input") || !state.renaming) return;
	if (e.key === "Enter") { e.preventDefault(); saveRename(state.renaming, e.target.value); }
	else if (e.key === "Escape") { e.preventDefault(); cancelRename(state.renaming); }
});
document.addEventListener("focusout", (e) => {
	if (e.target.matches?.(".rename-input") && e.target.isConnected && state.renaming) saveRename(state.renaming, e.target.value);
});

/** Clipboard with a fallback for when the Clipboard API is refused; never throws. */
async function writeClipboard(text) {
	try { await navigator.clipboard.writeText(text); return true; } catch {}
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "");
		ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		ta.remove();
		return ok;
	} catch { return false; }
}
async function copyText(text, btn, idle) {
	const ok = await writeClipboard(text);
	btn.textContent = ok ? "Copied" : "Copy failed";
	btn.classList.toggle("is-done", ok);
	setTimeout(() => { btn.textContent = idle; btn.classList.remove("is-done"); }, 1400);
}

/* ---------- tabs ---------- */
const TAB_KEYS = ["accounts", "add", "connect"]; // the ones with a tab button
let lastTab = "accounts"; // where the gear button goes back to
/* The sliding indicator and the cross-fading panels belong to the motion
   toolkit; app.js only sets aria-selected and lets the tablist sync. */
const motionTabs = zcaMotion.tabs(document.querySelector(".tabs"), { panels: $("panels") });
function showTab(name, animate = true) {
	if (name === "settings") {
		// Settings has no tab (the gear opens it): motion shows it with the same
		// cross-fade, selects no tab and hides the indicator.
		motionTabs.open($("tab-settings"), animate);
	} else {
		motionTabs.select($("tab-btn-" + name), animate); // slides the indicator, cross-fades the panels
	}
	for (const b of document.querySelectorAll(".tab")) {
		// With Settings open no tab is selected; the first stays reachable by keyboard.
		b.tabIndex = b.dataset.tab === name || (name === "settings" && b.dataset.tab === "accounts") ? 0 : -1;
	}
	$("settings-btn").setAttribute("aria-pressed", String(name === "settings"));
	// Settings is a detour: the app reopens on the last real tab, never on Settings.
	if (name !== "settings") {
		lastTab = name;
		try { localStorage.setItem("tab", name); } catch {}
	}
	if (name === "accounts") fitCharts(); // charts in a hidden tab have no width yet
	if (name === "add") warmLogin();
	if (name === "settings") renderSettings();
}
function onTabKey(e) {
	if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
	const i = TAB_KEYS.indexOf(document.activeElement?.dataset?.tab);
	if (i < 0) return;
	e.preventDefault();
	const next = TAB_KEYS[(i + (e.key === "ArrowRight" ? 1 : TAB_KEYS.length - 1)) % TAB_KEYS.length];
	showTab(next);
	$(`tab-btn-${next}`).focus();
}

/* ---------- settings (the server keeps them: the tray and background refresh need them) ---------- */
function renderSettings() {
	const s = state.settings;
	for (const b of document.querySelectorAll("#settings-form .seg-btn")) b.setAttribute("aria-pressed", String(String(s[b.dataset.set]) === b.dataset.val));
	for (const c of document.querySelectorAll("#settings-form input[data-set]")) c.checked = !!s[c.dataset.set];
}
/* macOS has no tray icon: the same settings say "keep running" and "login" there. */
if (window.ZCA_PLATFORM === "darwin") {
	document.getElementById("set-close-hint").textContent = 'The app keeps running and checking quotas, so "In use" and the forecasts stay current.';
	for (const b of document.querySelectorAll('#settings-form [data-set="closeToTray"]')) b.textContent = b.dataset.val === "true" ? "Keep running" : "Quit";
	const box = document.querySelector('#settings-form [data-set="startWithWindows"]')?.closest(".set-text");
	if (box) {
		box.querySelector(".set-name").textContent = "Start at login";
		box.querySelector(".hint").textContent = "Starts in the background when you sign in.";
	}
}
let statusTimer = null;
function settingsStatus(text) {
	clearTimeout(statusTimer);
	$("settings-status").textContent = text;
	if (text === "Saved.") statusTimer = setTimeout(() => ($("settings-status").textContent = ""), 2000);
}
async function saveSetting(key, value) {
	const r = await api(`/api/settings?${encodeURIComponent(key)}=${encodeURIComponent(value)}`, { method: "POST" }).catch(() => ({ error: "Can't reach the app. Close and reopen it." }));
	if (r?.settings || !r?.error) state.settings = r.settings ?? r;
	renderSettings();
	settingsStatus(r?.error ? r.error : "Saved.");
	if (key === "lowPct") { renderSummary(); renderAccounts(); }
	if (key === "refreshSec") load(false); // pick up the new pace
}
$("settings-form").addEventListener("click", (e) => {
	const b = e.target.closest(".seg-btn[data-set]");
	if (b && b.getAttribute("aria-pressed") !== "true") saveSetting(b.dataset.set, b.dataset.val);
});
$("settings-form").addEventListener("change", (e) => {
	if (e.target.matches("input[data-set]")) saveSetting(e.target.dataset.set, e.target.checked);
});
// aria-pressed, not `hidden`: a panel stays visible for a moment while it fades out.
$("settings-btn").onclick = () => showTab($("settings-btn").getAttribute("aria-pressed") === "true" ? lastTab : "settings");

/* ---------- updates (updater.mjs on the server; hidden entirely in demo mode) ---------- */
const ICON_UPDATE = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
/** The line under the card title: this app's version and what the flow is doing. */
function updateLine(u) {
	const v = u.currentVersion ?? "0.0.0-dev";
	if (u.state === "checking") return "Looking for a new version…";
	if (u.state === "downloading") return `Downloading ${u.latestVersion}…`;
	if (u.state === "installing") return "Installing…";
	if (u.state === "restarting") return "Restarting the app…";
	if (u.state === "ready-restart") return `Version ${u.latestVersion} is installed. Restart to switch to it.`;
	if (u.state === "available") return `Version ${u.latestVersion} is available (this app runs ${v})`;
	if (u.state === "up-to-date") return `Version ${v}, the latest release`;
	return `Version ${v}`;
}
const UPDATE_TAGS = { "up-to-date": ["ok", "Up to date"], "ready-restart": ["ok", "Installed"], available: ["warn", "Update available"], error: ["bad", "Failed"] };
function renderUpdateCard() {
	const u = state.update ?? { state: "idle" };
	const busy = u.state === "checking" || u.state === "downloading" || u.state === "installing" || u.state === "restarting";
	const check = `<button class="btn" type="button" data-upd="check"${busy ? " disabled" : ""}>${u.state === "checking" ? "Checking…" : "Check for updates"}</button>`;
	const install = u.state === "available"
		? `<button class="btn btn-primary" type="button" data-upd="install">Download &amp; install</button>`
		: u.state === "downloading" ? `<button class="btn btn-primary" type="button" disabled>Downloading…</button>`
		: u.state === "installing" ? `<button class="btn btn-primary" type="button" disabled>Installing…</button>` : "";
	const restart = u.state === "ready-restart" ? `<button class="btn btn-primary" type="button" data-upd="restart">Restart to update</button>` : "";
	const tag = UPDATE_TAGS[u.state] ? `<span class="status st-${UPDATE_TAGS[u.state][0]}"><i class="dot" aria-hidden="true"></i>${UPDATE_TAGS[u.state][1]}</span>` : "";
	const note = [];
	if (u.state === "ready-restart") {
		note.push(u.pending
			? `Something was holding the app folder open, so the swap finishes at the next start${u.pendingError ? ` (${u.pendingError})` : ""}.`
			: "The app closes, finishes the update and comes back on its own; this page reloads afterwards.");
	}
	if (u.state === "error" && u.error) note.push(u.error);
	patch($("updates-card"), `<section class="card upd-card">
<div class="conn-head"><span class="avatar avatar-lg upd-avatar" aria-hidden="true">${ICON_UPDATE}</span><div class="conn-who"><div class="conn-name"><span>Updates</span></div><div class="conn-mail">${esc(updateLine(u))}</div></div>${tag}</div>
<div class="btn-row">${check}${install}${restart}</div>
${note.length ? `<p class="upd-note${u.state === "error" ? " is-error" : ""}">${esc(note.join(" "))}</p>` : ""}
</section>`);
}
async function checkForUpdate() {
	if (["checking", "downloading", "installing"].includes(state.update?.state)) return;
	state.update = { ...state.update, state: "checking" };
	renderUpdateCard();
	const r = await api("/api/update/check", { method: "POST" }).catch((err) => ({ state: "error", error: String(err?.message ?? err) }));
	state.update = r;
	renderUpdateCard();
}
/** One click: download, verify, swap. The server moves the status along; the page polls it. */
let updatePoll = null;
async function installUpdateFlow() {
	const r = await api("/api/update/apply", { method: "POST" }).catch((err) => ({ error: String(err?.message ?? err) }));
	if (r.error && r.state === undefined) {
		state.update = { ...state.update, state: "error", error: r.error };
		renderUpdateCard();
		return;
	}
	state.update = r;
	renderUpdateCard();
	clearTimeout(updatePoll);
	const deadline = Date.now() + 240_000; // a download that outlives this is stuck: stop polling, show the failure
	const poll = async () => {
		const s = await api("/api/update/status").catch(() => null);
		if (s) {
			state.update = s;
			renderUpdateCard();
			if (s.state === "ready-restart" || s.state === "error") return;
		}
		if (Date.now() > deadline) {
			state.update = { ...state.update, state: "error", error: "The update didn't finish. Check for updates and try again." };
			renderUpdateCard();
			return;
		}
		updatePoll = setTimeout(poll, 1000);
	};
	updatePoll = setTimeout(poll, 1000);
}
/** Restart into the fresh tree: the old copy exits, a new one takes the port, then this page reloads (fresh token, fresh code). */
async function restartAppFlow() {
	clearTimeout(updatePoll); // an install poll has nowhere left to go once the app exits
	state.update = { ...state.update, state: "restarting" };
	renderUpdateCard();
	const r = await api("/api/update/restart", { method: "POST" }).catch(() => null);
	if (!r?.ok) {
		state.update = { ...state.update, state: "error", error: "The app didn't restart. Close it and open it again." };
		renderUpdateCard();
		return;
	}
	const t0 = Date.now();
	let sawDown = false; // the new server counts only after the old one went away, never in its last moments
	const wait = async () => {
		try {
			const res = await fetch("/", { cache: "no-store" });
			if (res.ok && sawDown) return location.reload();
		} catch {
			sawDown = true;
		}
		if (Date.now() - t0 > 30_000) {
			state.update = { ...state.update, state: "error", error: "The app didn't come back after the restart. Close it and open it again." };
			renderUpdateCard();
			return;
		}
		setTimeout(wait, 800);
	};
	setTimeout(wait, 1200);
}
$("updates-card").addEventListener("click", (e) => {
	const b = e.target.closest("[data-upd]");
	if (!b || b.disabled) return;
	if (b.dataset.upd === "check") checkForUpdate().catch(() => {});
	else if (b.dataset.upd === "install") installUpdateFlow();
	else if (b.dataset.upd === "restart") restartAppFlow();
});
/** The card and its auto-check (at start and every 6 h, per the autoUpdate setting). Demo mode gets neither. */
let updaterBooted = false;
async function initUpdater() {
	if (updaterBooted) return;
	updaterBooted = true;
	const demo = !!state.data?.demo;
	$("set-row-autoupdate").hidden = demo;
	if (demo) return;
	state.update = await api("/api/update/status").catch(() => ({ state: "idle" }));
	renderUpdateCard();
	$("updates-card").hidden = false;
	// Auto-check unless an install already sits at "restart needed", so don't lose it.
	if (state.settings.autoUpdate !== false && !["available", "ready-restart"].includes(state.update.state)) checkForUpdate().catch(() => {});
	setInterval(() => {
		if (!document.hidden && state.settings.autoUpdate !== false) checkForUpdate().catch(() => {});
	}, 6 * 3600 * 1000);
}

/* ---------- add account (sign-in) ---------- */
let loginTimer = null;
function showLogin(s) {
	if (!s?.state) s = { state: "failed", message: s?.error || "Sign-in didn't start. Try again." };
	const was = state.login.state;
	state.login = s;
	const waiting = s.state === "waiting";
	const panel = $("login-panel");
	panel.hidden = s.state === "idle";
	panel.dataset.tone = { done: "ok", failed: "bad", duplicate: "bad" }[s.state] ?? "";
	$("login-msg").textContent = s.message || "";
	$("login-url").textContent = s.url || "";
	$("login-linkbox").hidden = !(waiting && s.url);
	$("login-cancel").hidden = !waiting;
	$("login-start").disabled = waiting;
	setBrowserLabels(s.browser);
}
/** The two open buttons are named after the default browser and keep their names after a click; the message line says what happened. */
function setBrowserLabels(b) {
	if (!b) return;
	const privateLabel = b.privateName ? `Open in ${b.privateName.replace(/^an? /, "")}` : "";
	$("login-open").textContent = `Open in ${b.name}`;
	$("login-private").textContent = privateLabel || "Private window";
	$("login-private").hidden = !privateLabel;
	// Step 2 names the button the user will actually see.
	$("login-step-private").innerHTML = privateLabel
		? `If ${esc(b.name)} is signed in to a different Z.AI account, use <b>${esc(privateLabel)}</b> instead.`
		: "If that browser is signed in to a different Z.AI account, copy the link into a private window instead.";
}
/**
 * Opening the tab starts the sign-in tool in the background, so Start sign-in has its link ready (the tool needs ~2.5 s).
 * The server retires a standby after 5 min, so the page asks again every minute while the tab stays open.
 */
function warmLogin() {
	if (state.login.state === "waiting") return;
	api("/api/login/warm", { method: "POST" }).then((r) => setBrowserLabels(r?.browser)).catch(() => {});
}
setInterval(() => { if (!$("tab-add").hidden && !document.hidden) warmLogin(); }, 60_000);
function stopLoginPolling() { clearTimeout(loginTimer); loginTimer = null; }
function pollLogin() {
	if (loginTimer) return;
	// Fast until the link shows (so it appears the moment the tool prints it), then relaxed while the user signs in.
	const next = () => (loginTimer = setTimeout(tick, state.login.url ? 1500 : 250));
	const tick = async () => {
		const s = await api("/api/login/status").catch(() => null);
		if (!loginTimer) return; // cancelled meanwhile
		if (!s?.state) { stopLoginPolling(); return showLogin({ state: "failed", message: "Can't reach the app. Close it and open it again." }); }
		const was = state.login.state;
		showLogin(s);
		if (s.state !== "waiting") {
			stopLoginPolling();
			if (s.state === "done" && was !== "done") load(true);
			return;
		}
		next();
	};
	next();
}
async function startLogin() {
	const s = await api("/api/login/start", { method: "POST" }).catch(() => null);
	showLogin(s ?? { state: "failed", message: "Can't reach the app. Close it and open it again." });
	if (state.login.state === "waiting") pollLogin();
}
$("login-start").onclick = startLogin;
$("login-cancel").onclick = async () => {
	stopLoginPolling();
	await api("/api/login/cancel", { method: "POST" }).catch(() => null);
	showLogin((await api("/api/login/status").catch(() => null)) ?? { state: "cancelled", message: "Sign-in cancelled." });
	warmLogin(); // ready for the next try
};
// The server opens the page itself once the link is ready; these buttons re-open it.
async function openLogin(mode) {
	const r = await api(`/api/login/open?mode=${mode}`, { method: "POST" }).catch((err) => ({ error: String(err?.message ?? err) }));
	if (r?.error) return zcaMotion.toast(r.error, { kind: "error" });
	showLogin(r);
}
$("login-open").onclick = () => openLogin("default");
$("login-private").onclick = () => openLogin("private");
$("login-copy").onclick = () => copyText($("login-url").textContent, $("login-copy"), "Copy link");

/* ---------- boot ---------- */
/** `#<tab>` plus optional screenshot hooks (`&expand=…`, `&range=…`, `&login=1`). */
function readHash() {
	const [raw = "", ...params] = location.hash.slice(1).split("&");
	const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
	const hook = {};
	for (const p of params) { const i = p.indexOf("="); hook[i < 0 ? p : p.slice(0, i)] = i < 0 ? "" : decode(p.slice(i + 1)); }
	return { tab: TABS.includes(raw) ? raw : null, hook };
}
function applyHook(hook) {
	if (!state.data) return;
	let rerender = false;
	if (hook.range === "week" || hook.range === "day") { state.range = hook.range; rerender = true; } // never stored
	if (Object.hasOwn(SORTS, hook.sort ?? "")) { state.sort = hook.sort; showSort(); rerender = true; } // never stored
	if (hook.expand) {
		const keys = new Set(state.data.accounts.map((a) => a.key));
		state.expanded = new Set((hook.expand === "all" ? [...keys] : hook.expand.split(",")).filter((k) => keys.has(k)));
		rerender = true;
	}
	if (rerender) renderAll();
	if (hook.login === "1" && state.data.demo) startLogin();
}

const boot = readHash();
let stored = "accounts";
try { stored = localStorage.getItem("tab") || "accounts"; } catch {}
try { const s = localStorage.getItem("sort"); if (Object.hasOwn(SORTS, s)) state.sort = s; else if (Object.hasOwn(OLD_SORTS, s)) state.sort = OLD_SORTS[s]; } catch {}
try { state.hideNoPlan = localStorage.getItem("hideNoPlan") === "1"; } catch {}
try { state.range = localStorage.getItem("chartRange") === "week" ? "week" : "day"; } catch {}
const showSort = () => document.querySelectorAll("#sort-seg [data-sort]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === state.sort)));
showSort();
$("hide-no-plan").checked = state.hideNoPlan;
$("sort-seg").onclick = (e) => {
	const b = e.target.closest("[data-sort]");
	if (!b || b.dataset.sort === state.sort) return;
	state.sort = b.dataset.sort;
	try { localStorage.setItem("sort", state.sort); } catch {}
	showSort();
	renderAccounts();
};
$("hide-no-plan").onchange = (e) => {
	state.hideNoPlan = e.target.checked;
	try { localStorage.setItem("hideNoPlan", state.hideNoPlan ? "1" : "0"); } catch {}
	renderAccounts();
};
showTab(boot.tab ?? (TAB_KEYS.includes(stored) ? stored : "accounts"), false); // initial placement, no slide on boot; Settings is no tab
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
document.querySelector(".tabs").addEventListener("keydown", onTabKey);
$("refresh").onclick = () => load(true);
window.addEventListener("resize", () => fitCharts());
setInterval(tick, 5000);
setInterval(() => api("/api/ping").catch(() => {}), 20000);
api("/api/login/status").then((s) => { showLogin(s); if (s?.state === "waiting") pollLogin(); }).catch(() => {});
const firstSettings = api("/api/settings").then((s) => {
	if (!s || s.error) return;
	state.settings = s;
	renderSettings();
	if (state.data) { renderSummary(); renderAccounts(); } // the Low line may differ from the default
}).catch(() => {});
renderAll();
const firstLoad = load(false).then(() => applyHook(boot.hook));
Promise.all([firstLoad, firstSettings]).then(initUpdater); // the demo flag (first load) decides whether the updater exists at all
})();
