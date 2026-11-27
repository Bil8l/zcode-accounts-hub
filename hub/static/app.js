/**
 * app.js — the UI of "ZCode Accounts": a summary strip, one compact row per
 * account (expand it for the balances, a usage chart, plan end dates, the T3
 * Code status and the Connect / Disconnect / Remove actions), plus the "Add
 * account" and "Connect to T3 Code" tabs. Plain browser script, no build step.
 *
 * Structure: one `state` object; render functions that return an HTML string
 * per section; and keyed lists that replace only the rows whose HTML changed,
 * so a focused row, an armed Remove button or an open <details> survive the
 * 60 s refresh. Relative times ("refills in 3h 12m") live in [data-in]
 * elements that a clock tick updates without re-rendering. The API token is
 * injected by the server into window.ZCA_TOKEN.
 *
 * Screenshot hooks, read once from the URL hash and never stored:
 *   #accounts&expand=all        start with every row expanded
 *   #accounts&expand=<key,key>  …only those rows
 *   #add&login=1                start a sign-in on load (demo mode only)
 */
(() => {
"use strict";

const TOKEN = window.ZCA_TOKEN;
const $ = (id) => document.getElementById(id);
const api = (p, opts = {}) => fetch(p, { ...opts, headers: { "x-app-token": TOKEN } }).then((r) => r.json());
const TABS = ["accounts", "add", "connect"];
const REFRESH_MS = 60_000;
const ICON_CHEV = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>';

const state = {
	data: null, // last /api/accounts answer: { accounts, history, connect, at, demo? }
	offline: false, // the last load failed
	expanded: new Set(), // keys of the open rows
	login: { state: "idle" }, // last /api/login/status answer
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
/** Share of a balance that is left, 0–1. Without a total anything left counts as full. */
const frac = (b) => (b.total > 0 ? Math.max(0, Math.min(1, b.remaining / b.total)) : b.remaining > 0 ? 1 : 0);
/** ok / warn / bad: the only colors that carry a meaning. */
const level = (f) => (f > 0.5 ? "ok" : f > 0.2 ? "warn" : "bad");
const barHtml = (f) => `<span class="bar" aria-hidden="true"><i style="--x:${(f <= 0 ? 0 : Math.max(f, 0.012)).toFixed(4)};--c:var(--${level(f)})"></i></span>`;

/* ---------- accounts ---------- */
const balancesOf = (a) => (a.balances ?? []).slice().sort((x, y) => (y.priority ?? 0) - (x.priority ?? 0));
const accountName = (a) => a.user?.name || (a.isMain ? "Main account" : a.key);
const nameOf = (key) => { const a = state.data?.accounts.find((x) => x.key === key); return a ? accountName(a) : key; };
const domId = (key) => key.replace(/[^\w-]/g, "_");
const initial = (name) => esc(name[0]?.toUpperCase() || "?");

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
	if (best <= 0.2) return { tone: "warn", label: "Low" };
	return { tone: "ok", label: "Ready" };
}
const statusHtml = (s) => `<span class="status st-${s.tone}"><i class="dot" aria-hidden="true"></i>${s.label}</span>`;

/** Why an account has no bars: [note for the row, sentence for the expanded row]. */
const PROBLEMS = {
	offline: ["Couldn't reach Z.AI just now", "Couldn't reach Z.AI just now. This usually clears up by itself — try <b>Refresh</b>."],
	setup: ["Setup needed", "This account's folder isn't fully set up yet."],
	error: ["Couldn't read this account", "Couldn't read this account right now. Try <b>Refresh</b>."],
};
function accountProblem(a) {
	if (a.duplicateOf) return [`Same account as ${nameOf(a.duplicateOf)}`, `Same Z.AI account as <b>${esc(nameOf(a.duplicateOf))}</b> — this folder only repeats it, so it's safe to remove.`];
	if (!a.ok) {
		if (a.error === "signed_out") return ["Sign-in expired — add it again", "The sign-in for this account expired. Add it again under <b>Add account</b>."];
		if (a.error === "not_signed_in") return ["No sign-in in this folder", "This folder has no sign-in. Add the account again under <b>Add account</b>."];
		return PROBLEMS[a.error === "timeout" || a.error === "network" ? "offline" : a.error === "no_device_id" ? "setup" : "error"];
	}
	if (!balancesOf(a).length) return ["No ZCode plan on this account", "No ZCode plan on this account yet."];
	return null;
}

function t3Text(a) {
	if (!a.t3?.connected) return "Not in T3 Code";
	return `Connected as “${a.t3.displayName || "ZCode"}”${a.t3.enabled === false ? " (switched off in T3 Code)" : ""}`;
}
/** Whether this account can be its own T3 Code provider (not the main one, a duplicate or one without a sign-in). */
const canConnect = (a) => !a.isMain && !!a.user?.id && !a.duplicateOf && a.error !== "signed_out" && a.error !== "not_signed_in";
/** The one T3 Code action this account allows, if any. */
function t3Button(a) {
	if (!canConnect(a)) return "";
	if (!a.t3?.connected) return `<button class="btn btn-primary" type="button" data-act="connect" data-key="${esc(a.key)}">Connect to T3 Code</button>`;
	return a.t3.ours ? `<button class="btn" type="button" data-act="disconnect" data-key="${esc(a.key)}">Disconnect</button>` : "";
}
const removeButton = (a) => (a.isMain ? "" : `<button class="btn btn-danger" type="button" data-act="remove" data-key="${esc(a.key)}">Remove</button>`);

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
const CHART = { height: 136, padL: 30, padR: 6, padT: 8, padB: 18, rangeMs: 24 * 3600e3 };
const fmtSpan = (ms) => (ms < 60e3 ? "<1 min" : ms < 90 * 60e3 ? `${Math.max(1, Math.round(ms / 60e3))} min` : `${Math.round(ms / 3600e3)} h`);
const fmtTick = (ms, span) => new Date(ms).toLocaleTimeString([], span > 26 * 3600e3 ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });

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

/** Time range: from the first reading inside the last 24 h until now (at least 10 min wide). */
function chartDomain(series) {
	const now = Date.now();
	const firstWithin = (ms) => {
		let t = Infinity;
		for (const s of series) for (const p of s.pts) if (p[0] >= now - ms && p[0] < t) t = p[0];
		return t;
	};
	let t0 = firstWithin(CHART.rangeMs);
	if (!Number.isFinite(t0)) t0 = firstWithin(7 * CHART.rangeMs);
	if (!Number.isFinite(t0)) t0 = Math.min(...series.flatMap((s) => s.pts).map((p) => p[0]));
	const t1 = Math.max(now, ...series.flatMap((s) => s.pts).map((p) => p[0]));
	if (t1 - t0 < 10 * 60e3) t0 = t1 - 10 * 60e3;
	return { t0, t1 };
}

/** The chart as an SVG drawn at `width` px (0–100 % left, grid at 100/50/0, three time ticks). */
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
	const ticks = [t0, (t0 + t1) / 2, t1].map((t, i) => `<text x="${x(t).toFixed(1)}" y="${H - 4}" text-anchor="${["start", "middle", "end"][i]}">${esc(fmtTick(t, t1 - t0))}</text>`).join("");
	const lines = series.map((s) => {
		const i = s.pts.findIndex((p) => p[0] >= t0);
		if (i < 0) return "";
		// Start at the reading before the window so the line reaches the left edge.
		const pts = i > 0 ? [[t0, s.pts[i - 1][1]], ...s.pts.slice(i)] : s.pts.slice(i);
		const d = pts.map((p, n) => `${n ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
		const last = pts[pts.length - 1];
		return `<path d="${d}" fill="none" style="stroke:${s.color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/><circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="2.5" style="fill:${s.color}"/>`;
	}).join("");
	return `<svg viewBox="0 0 ${width} ${H}" width="${width}" height="${H}" role="img" aria-label="Quota left over time, one line per balance">${grid}${ticks}${lines}</svg>`;
}

function chartSection(a) {
	const series = chartSeries(a);
	if (!series.length) {
		return `<section class="sec"><h3 class="sec-title overline">Usage</h3><div class="chart-empty">No readings yet — the line builds up with every refresh.</div></section>`;
	}
	const { t0, t1 } = chartDomain(series);
	const legend = series.map((s) => `<li><i class="swatch" style="--c:${s.color}"${s.dash ? ` data-dash="${DASHES.indexOf(s.dash)}"` : ""}></i>${esc(s.label)}</li>`).join("");
	return `<section class="sec"><div class="chart-head"><h3 class="sec-title overline">Usage</h3><span class="chart-range">last ${fmtSpan(t1 - t0)}</span></div><div class="chart" data-chart="${esc(a.key)}"></div><ul class="legend">${legend}</ul></section>`;
}

/** Draw (or redraw at a new width) every visible chart. Charts are drawn after mounting because they need their pixel width. */
function fitCharts(force = false) {
	for (const el of document.querySelectorAll(".chart[data-chart]")) {
		const w = el.clientWidth;
		const a = state.data?.accounts.find((x) => x.key === el.dataset.chart);
		if (!w || !a || (!force && el.dataset.w === String(w))) continue;
		el.dataset.w = String(w);
		el.innerHTML = chartSvg(a, w);
	}
}

/* ---------- accounts tab: HTML per section ---------- */
function summaryHtml() {
	if (!state.data) return `<div class="empty">${state.offline ? "Can't reach the app — close and reopen it." : "Loading accounts…"}</div>`;
	const { accounts, models, ready, low, nextRefill } = summaryData();
	const tally = [];
	if (ready) tally.push(`<b class="st-ok">${ready} ready</b>`);
	if (low) tally.push(`<b class="st-warn">${low} low</b>`);
	if (!tally.length) tally.push(accounts.length ? `<b class="st-mute">none ready</b>` : "no accounts yet");
	const tiles = models.length
		? `<div class="tiles">${models.map((m) => `<div class="tile"><div class="tile-model">${esc(m.model)}</div><div class="tile-value">${fmtUnits(m.remaining)}<small>left</small></div></div>`).join("")}</div>`
		: `<div class="summary-foot">No plan quota found yet.</div>`;
	const refill = nextRefill ? `<div class="summary-foot">Daily refill in <span data-in="${nextRefill}">${fmtIn(nextRefill)}</span> · ${fmtClock(nextRefill + 1)}</div>` : "";
	return `<div class="summary-head"><span class="overline">All accounts</span><span class="summary-meta">${tally.join(" · ")}</span></div>${tiles}${refill}`;
}

function barsHtml(a) {
	const problem = accountProblem(a);
	if (problem) return `<span class="bars"><span class="row-note">${esc(problem[0])}</span></span>`;
	const bars = mergedBalances(a).map((m) => `<span class="mini"><span class="mini-model">${esc(m.model)}</span>${barHtml(frac(m))}<span class="mini-val">${pct(frac(m))} left</span></span>`).join("");
	return `<span class="bars">${bars}</span>`;
}

/** A collapsed row is one real <button>; the details below it only exist while it is open. */
function rowHtml(a) {
	const open = state.expanded.has(a.key);
	const name = accountName(a);
	const bodyId = `acct-body-${domId(a.key)}`;
	return `<section class="acct${open ? " is-open" : ""}" data-acct="${esc(a.key)}">
<button class="row" type="button" data-key="${esc(a.key)}" aria-expanded="${open}" aria-controls="${bodyId}">
<span class="avatar${a.user?.id ? "" : " is-off"}" aria-hidden="true">${initial(name)}</span>
<span class="row-main">
<span class="row-head"><span class="row-name"><span>${esc(name)}</span>${a.isMain ? `<span class="tag">Main</span>` : ""}</span>${statusHtml(accountStatus(a))}</span>
${barsHtml(a)}
</span>
<span class="chev" aria-hidden="true">${ICON_CHEV}</span>
</button>
<div class="body" id="${bodyId}"${open ? "" : " hidden"}>${open ? detailsHtml(a) : ""}</div>
</section>`;
}

function balancesSection(list) {
	const ofModel = new Map();
	for (const b of list) ofModel.set(b.model, (ofModel.get(b.model) ?? 0) + 1);
	const seen = new Set();
	const rows = list.map((b) => {
		const f = frac(b);
		const recurring = b.period !== "one_time" && b.periodEnd;
		const when = recurring ? `refills in <span data-in="${b.periodEnd}">${fmtIn(b.periodEnd)}</span> · ${fmtClock(b.periodEnd + 1)}` : b.expiresAt ? `expires ${fmtDate(b.expiresAt)}` : "no expiry";
		const first = ofModel.get(b.model) > 1 && !seen.has(b.model) && seen.add(b.model);
		const period = b.period === "one_time" ? "one-time" : b.period || "one-time";
		return `<div class="bal">
<div class="bal-head"><span class="bal-model">${esc(b.model)}</span><span class="tag">${esc(planLabel(b.planName))}</span><span class="tag">${esc(period)}</span>${first ? `<span class="tag">used first</span>` : ""}<span class="bal-pct">${pct1(f)}<small>left</small></span></div>
${barHtml(f)}
<div class="bal-meta"><span title="${fmtInt(b.remaining)} of ${fmtInt(b.total)} tokens">${fmtUnits(b.remaining)} of ${fmtUnits(b.total)} tokens left</span><span>${when}</span></div>
</div>`;
	}).join("");
	return `<section class="sec"><h3 class="sec-title overline">Balances</h3>${rows}</section>`;
}

/** Expanded part of a row: what the collapsed view leaves out. */
function detailsHtml(a) {
	const problem = accountProblem(a);
	if (problem) {
		return `<div class="sec"><p class="note">${problem[1]}</p>${a.duplicateOf ? `<code class="path">${esc(a.tree)}</code>` : ""}</div>${actionsHtml(a)}`;
	}
	return [balancesSection(balancesOf(a)), chartSection(a), factsHtml(a), actionsHtml(a)].join("");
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
	body.hidden = !open;
	body.innerHTML = open ? detailsHtml(a) : "";
	if (open) fitCharts();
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
		...(a.isMain ? [] : [["Variable", "ZCODE_HOME"], ["Value", a.tree]]),
	];
	const manual = fields.map(([label, value]) => `<div class="field"><span class="field-label">${esc(label)}</span><code>${esc(value)}</code><button class="btn" type="button" data-copy="${esc(value)}">Copy</button></div>`).join("");
	return `<section class="card" data-acct="${esc(a.key)}">
<div class="conn-head"><span class="avatar avatar-lg" aria-hidden="true">${initial(name)}</span><div class="conn-who"><div class="conn-name"><span>${esc(name)}</span>${a.isMain ? `<span class="tag">Main</span>` : ""}</div><div class="conn-mail">${esc(a.user?.email || "")}</div></div>${statusHtml(accountStatus(a))}</div>
<div class="conn-t3"><span class="conn-t3-text">${esc(t3Text(a))}</span>${t3Button(a)}</div>
<details><summary>Manual setup values</summary><div class="fields">${manual}</div></details>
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
const loadingHtml = () => `<div class="empty">${state.offline ? "Can't reach the app — close and reopen it." : "Loading accounts…"}</div>`;

/* ---------- render ---------- */
const rowCache = new Map(), connectCache = new Map();
function renderSummary() { patch($("summary"), summaryHtml()); }
function renderAccounts() {
	if (!state.data) { rowCache.clear(); $("acct-list").innerHTML = loadingHtml(); return; }
	const keys = new Set(state.data.accounts.map((a) => a.key));
	for (const key of [...state.expanded]) if (!keys.has(key)) state.expanded.delete(key);
	patchList($("acct-list"), state.data.accounts, rowHtml, rowCache);
	fitCharts();
}
function renderConnect() {
	if (!state.data) { connectCache.clear(); $("connect-list").innerHTML = loadingHtml(); return; }
	const items = state.data.accounts.filter((a) => a.user?.id && !a.duplicateOf);
	if (!items.length) { connectCache.clear(); $("connect-list").innerHTML = `<div class="empty">No accounts to connect yet.</div>`; return; }
	patchList($("connect-list"), items, connectCardHtml, connectCache);
}
/** "updated 3 min ago" and every relative time, without touching the rest. */
function tick() {
	$("updated").textContent = state.offline ? "app stopped — reopen it" : state.data ? "updated " + ago(state.data.at) : "loading…";
	for (const el of document.querySelectorAll("[data-in]")) el.textContent = fmtIn(Number(el.dataset.in));
}
function renderAll() { renderSummary(); renderAccounts(); renderConnect(); tick(); }

async function load(force) {
	$("refresh").disabled = true;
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
}

/* ---------- events ---------- */
const BUSY_LABEL = { connect: "Connecting…", disconnect: "Disconnecting…", remove: "Removing…" };
async function runAction(btn) {
	const { act, key } = btn.dataset;
	if (act === "remove" && !btn.dataset.armed) {
		// Two-step confirm: the first click arms the button for a few seconds.
		btn.dataset.armed = "1";
		btn.textContent = "Click again to remove";
		setTimeout(() => { if (btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = "Remove"; } }, 4000);
		return;
	}
	btn.disabled = true;
	btn.textContent = BUSY_LABEL[act] ?? "…";
	const r = await api(`/api/${act}?key=${encodeURIComponent(key)}`, { method: "POST" }).catch((err) => ({ error: String(err) }));
	if (r.error) alert(r.error);
	rowCache.delete(key); connectCache.delete(key); // rebuild that row even if the data looks the same
	await load(true);
}

document.addEventListener("click", (e) => {
	const copy = e.target.closest("[data-copy]");
	if (copy) return copyText(copy.dataset.copy, copy, "Copy");
	const btn = e.target.closest("[data-act]");
	if (btn) return btn.disabled ? undefined : runAction(btn);
	const row = e.target.closest(".row[data-key]");
	if (row) setExpanded(row.dataset.key, row.getAttribute("aria-expanded") !== "true");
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
function showTab(name) {
	for (const b of document.querySelectorAll(".tab")) {
		const on = b.dataset.tab === name;
		b.setAttribute("aria-selected", String(on));
		b.tabIndex = on ? 0 : -1;
	}
	for (const t of TABS) $("tab-" + t).hidden = t !== name;
	try { localStorage.setItem("tab", name); } catch {}
	if (name === "accounts") fitCharts(); // charts in a hidden tab have no width yet
}
function onTabKey(e) {
	if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
	const i = TABS.indexOf(document.activeElement?.dataset?.tab);
	if (i < 0) return;
	e.preventDefault();
	const next = TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length];
	showTab(next);
	$(`tab-btn-${next}`).focus();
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
	if (waiting && was !== "waiting") $("login-open").textContent = "Open in private window";
}
function stopLoginPolling() { clearInterval(loginTimer); loginTimer = null; }
function pollLogin() {
	if (loginTimer) return;
	loginTimer = setInterval(async () => {
		const s = await api("/api/login/status").catch(() => null);
		if (!s?.state) { stopLoginPolling(); return showLogin({ state: "failed", message: "Can't reach the app — close and reopen it." }); }
		const was = state.login.state;
		showLogin(s);
		if (s.state !== "waiting") {
			stopLoginPolling();
			if (s.state === "done" && was !== "done") load(true);
		}
	}, 1500);
}
async function startLogin() {
	const s = await api("/api/login/start", { method: "POST" }).catch(() => null);
	showLogin(s ?? { state: "failed", message: "Can't reach the app — close and reopen it." });
	if (state.login.state === "waiting") pollLogin();
}
$("login-start").onclick = startLogin;
$("login-cancel").onclick = async () => {
	stopLoginPolling();
	await api("/api/login/cancel", { method: "POST" }).catch(() => null);
	showLogin((await api("/api/login/status").catch(() => null)) ?? { state: "cancelled", message: "Sign-in cancelled." });
};
$("login-open").onclick = async () => {
	const r = await api("/api/login/open", { method: "POST" }).catch((err) => ({ error: String(err) }));
	if (r.error) alert(r.error);
	else $("login-open").textContent = `Opened in ${r.browser} — sign in there`;
};
$("login-copy").onclick = () => copyText($("login-url").textContent, $("login-copy"), "Copy link");

/* ---------- boot ---------- */
/** `#<tab>` plus optional screenshot hooks (`&expand=…`, `&login=1`). */
function readHash() {
	const [raw = "", ...params] = location.hash.slice(1).split("&");
	const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
	const hook = {};
	for (const p of params) { const i = p.indexOf("="); hook[i < 0 ? p : p.slice(0, i)] = i < 0 ? "" : decode(p.slice(i + 1)); }
	return { tab: TABS.includes(raw) ? raw : null, hook };
}
function applyHook(hook) {
	if (!state.data) return;
	if (hook.expand) {
		const keys = new Set(state.data.accounts.map((a) => a.key));
		state.expanded = new Set((hook.expand === "all" ? [...keys] : hook.expand.split(",")).filter((k) => keys.has(k)));
		renderAll();
	}
	if (hook.login === "1" && state.data.demo) startLogin();
}

const boot = readHash();
let stored = "accounts";
try { stored = localStorage.getItem("tab") || "accounts"; } catch {}
showTab(boot.tab ?? (TABS.includes(stored) ? stored : "accounts"));
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
document.querySelector(".tabs").addEventListener("keydown", onTabKey);
$("refresh").onclick = () => load(true);
window.addEventListener("resize", () => fitCharts());
setInterval(tick, 5000);
setInterval(() => load(false), REFRESH_MS);
setInterval(() => api("/api/ping").catch(() => {}), 20000);
api("/api/login/status").then((s) => { showLogin(s); if (s?.state === "waiting") pollLogin(); }).catch(() => {});
renderAll();
load(false).then(() => applyHook(boot.hook));
})();
