/**
 * smoke-ui.mjs — drives the app in DEMO mode from headless Edge over the
 * Chrome DevTools Protocol (Node built-in fetch + WebSocket, no npm installs)
 * and checks the issue #4 UI features, the issue #3 motion wiring and every
 * existing flow:
 *
 *   forecast lines (expanded + collapsed hint) · avatar chips (issue #23: a
 *   deterministic color per account, centered on the text, is-off keeps the
 *   muted dashed style) · sort & filter (+ persistence)
 *   chart range switch + keyboard readout · nicknames (set / show / clear /
 *   connect-tab provider name / T3 status) · settings (gear, save, reload; the
 *   countdown is gone) · expand/collapse (grid-rows height) · connect
 *   (spinner→check→idle) · disconnect · two-step remove (dissolve) · sign-in
 *   start/cancel · open-in-browser buttons · empty state · copy buttons ·
 *   toasts on connect / disconnect / remove / label save / refused action ·
 *   sliding tab indicator · first-load stagger · no alert() dialogs · the same
 *   core flow again under prefers-reduced-motion · zero console errors
 *
 * Usage: node hub/tools/smoke-ui.mjs
 * Starts its own demo server on a random port and a throwaway Edge profile —
 * nothing real is touched. Exit code 0 = every check passed.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.dirname(HERE);
const APP_PORT = 47600 + Math.floor(Math.random() * 200);
const CDP_PORT = 49300 + Math.floor(Math.random() * 200);
const APP_URL = `http://127.0.0.1:${APP_PORT}/#accounts`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, [path.join(HUB, "accounts-app.mjs"), "--no-open"], {
	env: { ...process.env, ZCA_DEMO: "1", ZCA_PORT: String(APP_PORT) },
	stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((resolve, reject) => {
	server.stdout.on("data", (d) => String(d).includes("ZCode Accounts on") && resolve());
	server.on("exit", (c) => reject(new Error("demo server exited " + c)));
	setTimeout(() => reject(new Error("demo server did not start")), 10_000);
});
console.log(`demo server on http://127.0.0.1:${APP_PORT}`);

const edge = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"].find(existsSync);
if (!edge) throw new Error("Microsoft Edge not found");
const profile = mkdtempSync(path.join(tmpdir(), "zca-smoke-"));
const browser = spawn(edge, [
	"--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
	`--remote-debugging-port=${CDP_PORT}`, "--remote-allow-origins=*",
	`--user-data-dir=${profile}`, "--window-size=480,820", "about:blank",
], { stdio: "ignore" });

let ws, cdp;

/** Minimal CDP connection: request/response by id, events to listeners. */
class Cdp {
	constructor(ws) {
		this.id = 0;
		this.pending = new Map();
		this.listeners = new Map();
		ws.addEventListener("message", (ev) => {
			const m = JSON.parse(ev.data);
			if (m.id && this.pending.has(m.id)) {
				const { resolve, reject } = this.pending.get(m.id);
				this.pending.delete(m.id);
				m.error ? reject(new Error(m.error.message)) : resolve(m.result);
			} else if (m.method) {
				for (const fn of this.listeners.get(m.method) ?? []) fn(m.params);
			}
		});
	}
	send(method, params = {}) {
		const id = ++this.id;
		ws.send(JSON.stringify({ id, method, params }));
		return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
	}
	on(method, fn) {
		let set = this.listeners.get(method);
		if (!set) this.listeners.set(method, (set = new Set()));
		set.add(fn);
		return () => set.delete(fn);
	}
	once(method) {
		return new Promise((resolve) => {
			const off = this.on(method, () => { off(); resolve(); });
		});
	}
}

try {
	// Wait for the DevTools endpoint, then take the page target's WebSocket.
	let targets = null;
	for (let i = 0; i < 100 && !targets; i++) {
		try {
			const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
			const page = list.find((t) => t.type === "page");
			if (page?.webSocketDebuggerUrl) targets = page;
		} catch {}
		if (!targets) await sleep(150);
	}
	if (!targets) throw new Error("Edge DevTools endpoint never came up");

	ws = new WebSocket(targets.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", () => reject(new Error("CDP WebSocket failed"))); });
	cdp = new Cdp(ws);

	/* ---------- CDP helpers ---------- */
	const consoleErrors = [];
	let dialogCount = 0; // alert()/confirm() would open one; the app must never
	cdp.on("Page.javascriptDialogOpening", () => dialogCount++);
	cdp.on("Runtime.consoleAPICalled", (p) => { if (p.type === "error") consoleErrors.push(p.args?.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 200) || "console.error"); });
	cdp.on("Runtime.exceptionThrown", (p) => consoleErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "exception"));
	cdp.on("Log.entryAdded", (p) => { if (p.entry?.level === "error") consoleErrors.push(String(p.entry.text).slice(0, 200)); });

	await cdp.send("Page.enable");
	await cdp.send("Runtime.enable");
	await cdp.send("Log.enable");

	async function evalJs(expression) {
		const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
		if (r.exceptionDetails) throw new Error("page eval failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + "\n  in: " + expression.slice(0, 300));
		return r.result.value;
	}
	async function waitFor(expression, desc, timeoutMs = 8000) {
		const t0 = Date.now();
		for (;;) {
			if (await evalJs(expression)) return;
			if (Date.now() - t0 > timeoutMs) throw new Error("timeout waiting for " + desc);
			await sleep(150);
		}
	}
	/**
	 * Whether the page is drawing frames. Windows can mark the invisible headless window as covered
	 * (visibilityState "hidden"), which freezes CSS transitions and animations, so an animated size
	 * or position never settles then. That made the old pixel waits flaky.
	 */
	const drawing = () => evalJs(`document.visibilityState === "visible"`);
	/** Poll an animated pixel value until ok(value). Returns null if the page stops drawing: the caller then checks state only. */
	async function settledValue(expression, ok, timeoutMs = 2500) {
		const t0 = Date.now();
		for (;;) {
			if (!(await drawing())) return null;
			const v = await evalJs(expression);
			if (ok(v) || Date.now() - t0 > timeoutMs) return v;
			await sleep(100);
		}
	}
	const notDrawing = "page not drawing frames: state checked, pixels skipped";
	async function navigate() {
		// The old page satisfies "readyState complete", so gate on the new page's load event.
		// Navigating to the very same URL (hash included) is same-document, so reload instead.
		const loaded = cdp.once("Page.loadEventFired");
		if ((await evalJs("location.href")) === APP_URL) await cdp.send("Page.reload");
		else await cdp.send("Page.navigate", { url: APP_URL });
		await loaded;
		await waitFor("!!window.zcaForecast && document.querySelectorAll('#acct-list .acct').length > 0", "app to boot");
		await sleep(250); // first render + chart fit settle
	}
	const rows = () => "[...document.querySelectorAll('#acct-list .acct')].map(s => s.dataset.acct)";

	/* ---------- checks ---------- */
	let passed = 0;
	const failures = [];
	const check = (name, cond, extra = "") => {
		if (cond) { passed++; console.log("ok  -", name); }
		else { failures.push(name + (extra ? ` — ${extra}` : "")); console.log("FAIL", name, extra); }
	};

	await navigate();

	/* 1. burn-rate forecast: warn when a grant's tokens would expire unused, never when a balance runs out */
	await evalJs(`(() => { for (const k of ["main", "acct-demo-stock", "acct-demo-low"]) document.querySelector('[data-acct="' + k + '"] .row').click(); })()`);
	check("forecast script loaded before app.js", await evalJs("!!window.zcaForecast"));
	const forecasts = (k) => evalJs(`[...document.querySelectorAll('#acct-body-${k} .bal-forecast')].map(e => (e.classList.contains('is-low') ? "WARN " : "") + e.textContent)`);
	const hintOf = (k) => evalJs(`document.querySelector('[data-acct="${k}"] .row-hint')?.textContent ?? ""`);
	const mainFc = await forecasts("main");
	check("Lev's daily balances forecast 'Lasts until the refill', no warning", mainFc.filter((t) => t === "Lasts until the refill").length === 2, JSON.stringify(mainFc));
	check("Lev's Weekend Build (behind pace) warns: tokens left at the end, pace needed vs now",
		mainFc.some((t) => /^WARN ~\d+(\.\d+)?M will expire unused (at|on) .+\. Needs ~3\.87M\/h to use it all, now ~1\.5M\/h\.$/.test(t)), JSON.stringify(mainFc));
	check("Lev's collapsed row shows the '~…M expire unused' hint", /^~14\d(\.\d+)?M expire unused$/.test(await hintOf("main")), JSON.stringify(await hintOf("main")));
	const stockFc = await forecasts("acct-demo-stock");
	check("Stock's Weekend Build (on pace) gets a calm 'all used by' note", stockFc.length === 1 && /^On pace: all used by ~.+\d{1,2}:\d{2}/.test(stockFc[0]), JSON.stringify(stockFc));
	check("Stock's row has no warning hint", (await hintOf("acct-demo-stock")) === "");
	const lowFc = await forecasts("acct-demo-low");
	check("Mira's fast daily burn still reads 'At this pace: empty around …'", lowFc.some((t) => /^At this pace: empty around \d{1,2}:\d{2}/.test(t)), JSON.stringify(lowFc));
	check("running out early is not a warning (daily plans never warn)", !lowFc.some((t) => t.startsWith("WARN")) && (await hintOf("acct-demo-low")) === "", JSON.stringify(lowFc));
	await evalJs(`(() => { for (const k of ["main", "acct-demo-stock", "acct-demo-low"]) document.querySelector('[data-acct="' + k + '"] .row').click(); })()`);

	/* 1b. avatar chip (issue #23): a deterministic color per account, centered on the text */
	const rowColors = await evalJs(`Object.fromEntries([...document.querySelectorAll('#acct-list .row .avatar')].map(el => [el.closest('.acct').dataset.acct, el.dataset.c]))`);
	check("every row avatar carries a chip color 1 to 5", Object.keys(rowColors).length > 0 && Object.values(rowColors).every((c) => ["1", "2", "3", "4", "5"].includes(c)), JSON.stringify(rowColors));
	check("the demo accounts get distinct chip colors", new Set(Object.values(rowColors)).size >= 4, JSON.stringify(rowColors));
	const connColors = await evalJs(`Object.fromEntries([...document.querySelectorAll('#connect-list .avatar')].map(el => [el.closest('.card').dataset.acct, el.dataset.c]))`);
	check("connect-card chips hash to the same color as their row", ["main", "acct-demo-stock", "acct-demo-low", "acct-demo-empty", "acct-demo-out"].every((k) => connColors[k] === rowColors[k]), JSON.stringify([rowColors, connColors]));
	const align = await evalJs(`(() => {
		const row = document.querySelector('#acct-list .acct:not(.is-open) .row');
		const av = row.querySelector('.avatar');
		const ac = av.getBoundingClientRect(), mc = row.querySelector('.row-main').getBoundingClientRect();
		const cs = getComputedStyle(av);
		return { self: cs.alignSelf, mt: cs.marginTop, off: Math.abs((ac.top + ac.height / 2) - (mc.top + mc.height / 2)) };
	})()`);
	check("row chip centers against the whole .row-main block", align.self === "center" && align.off <= 1, JSON.stringify(align));
	check("row chip has no negative margin fudge", parseFloat(align.mt) === 0, align.mt);
	// Sorting reorders the rows; the color must follow the account, not the position.
	const orderBefore = await evalJs(rows());
	await evalJs(`document.querySelector('#sort-seg [data-sort="recent"]').click()`);
	await sleep(100);
	check("the re-sort actually moves rows", JSON.stringify(await evalJs(rows())) !== JSON.stringify(orderBefore));
	const sorted = await evalJs(`Object.fromEntries([...document.querySelectorAll('#acct-list .row .avatar')].map(el => [el.closest('.acct').dataset.acct, el.dataset.c]))`);
	const sameColors = JSON.stringify(Object.entries(sorted).sort()) === JSON.stringify(Object.entries(rowColors).sort());
	check("chip color follows the account key across a re-sort", sameColors, JSON.stringify([rowColors, sorted]));
	await evalJs(`document.querySelector('#sort-seg [data-sort="quota"]').click()`);
	await sleep(100);
	// A folder without any sign-in (user null) keeps the muted dashed chip. Demo
	// data has no such folder, so one /api/accounts answer is rewritten on the way in.
	await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
	if (location.hash.includes("off=1")) {
		const realFetch = window.fetch;
		window.fetch = (input, init) => {
			const url = String(typeof input === "string" ? input : input?.url ?? "");
			if (url.includes("/api/accounts")) {
				return realFetch(input, init).then((r) => r.json()).then((d) => {
					const a = d.accounts.find((x) => x.key === "acct-demo-out");
					if (a) { a.user = null; a.error = "not_signed_in"; }
					return new Response(JSON.stringify(d), { status: 200, headers: { "Content-Type": "application/json" } });
				});
			}
			return realFetch(input, init);
		};
	}
` });
	const blankOff = cdp.once("Page.loadEventFired");
	await cdp.send("Page.navigate", { url: "about:blank" });
	await blankOff;
	const loadedOff = cdp.once("Page.loadEventFired");
	await cdp.send("Page.navigate", { url: `http://127.0.0.1:${APP_PORT}/#accounts&off=1` });
	await loadedOff;
	await waitFor(`!!document.querySelector('[data-acct="acct-demo-out"] .avatar.is-off')`, "the signed-out chip");
	check("signed-out folder keeps the muted dashed chip and its color", (await evalJs(`document.querySelector('[data-acct="acct-demo-out"] .avatar.is-off')?.dataset.c`)) === rowColors["acct-demo-out"], rowColors["acct-demo-out"]);
	// Back through about:blank: a hash-only change (#accounts&off=1 -> #accounts) would
	// be a same-document navigation, which navigate()'s load wait never sees.
	const blankBack = cdp.once("Page.loadEventFired");
	await cdp.send("Page.navigate", { url: "about:blank" });
	await blankBack;
	await navigate();

	/* 2. sort & filter */
	// The chip check above clicked sorts, which saves one: start this section with nothing saved.
	await evalJs(`localStorage.removeItem("sort")`);
	await navigate();
	// Use first (the default): Stock's grant ends first (55 h) so it leads although Lev
	// (62 h) has more tokens that would expire unused and more % left; daily-only Mira next; no-plan last.
	const USE_ORDER = ["acct-demo-stock", "main", "acct-demo-low", "acct-demo-out", "acct-demo-empty", "acct-demo-dup"];
	const order0 = await evalJs(rows());
	const pressedSort = () => evalJs(`[...document.querySelectorAll('#sort-seg [aria-pressed="true"]')].map(b => b.dataset.sort)`);
	const sortBy = async (key) => { await evalJs(`document.querySelector('#sort-seg [data-sort="${key}"]').click()`); await sleep(100); };
	check("sort is a row of buttons, 'Use first' pressed by default", JSON.stringify(await pressedSort()) === '["use"]' && (await evalJs(`document.querySelectorAll('#sort-seg .seg-btn').length`)) === 3);
	check("default 'Use first': the grant that ends soonest leads, not the one with most at risk", JSON.stringify(order0) === JSON.stringify(USE_ORDER), JSON.stringify(order0));
	check("the use-first button reads 'Use first'", (await evalJs(`document.querySelector('#sort-seg [data-sort="use"]').textContent`)) === "Use first");
	const nextUpRows = () => evalJs(`[...document.querySelectorAll('#acct-list .tag-next')].map(t => t.closest('.acct').dataset.acct)`);
	check("exactly one 'Next up' tag, on the top 'Use first' account", JSON.stringify(await nextUpRows()) === '["acct-demo-stock"]', JSON.stringify(await nextUpRows()));
	check("'Least left', 'Name' and 'Runs out first' are gone", await evalJs(`!document.querySelector('#sort-seg [data-sort="least"], #sort-seg [data-sort="name"], #sort-seg [data-sort="runout"]')`));
	const QUOTA_ORDER = ["main", "acct-demo-stock", "acct-demo-low", "acct-demo-out", "acct-demo-empty", "acct-demo-dup"];
	await sortBy("quota");
	const orderQ = await evalJs(rows());
	check("'Most left' sort (main 80% > stock 76.7% > low 8%)", JSON.stringify(orderQ.slice(0, 3)) === JSON.stringify(QUOTA_ORDER.slice(0, 3)), JSON.stringify(orderQ));
	check("accounts without balances sort last", orderQ.slice(3).every((k) => ["acct-demo-empty", "acct-demo-out", "acct-demo-dup"].includes(k)), JSON.stringify(orderQ.slice(3)));
	check("only the clicked sort button is pressed", JSON.stringify(await pressedSort()) === '["quota"]', JSON.stringify(await pressedSort()));
	// Recently used: Lev (in use, 40 s) > Stock (in use, 2 min) > Mira (used 25 min ago) > never used, by name.
	const RECENT_ORDER = ["main", "acct-demo-stock", "acct-demo-low", "acct-demo-out", "acct-demo-empty", "acct-demo-dup"];
	await sortBy("recent");
	check("recently-used sort: in use first, then by last use", JSON.stringify(await evalJs(rows())) === JSON.stringify(RECENT_ORDER), JSON.stringify(await evalJs(rows())));
	const usedText = (k) => evalJs(`document.querySelector('[data-acct="${k}"] .row-name')?.textContent ?? ""`);
	check("accounts in use show an 'In use' tag", (await evalJs(`[...document.querySelectorAll('#acct-list .tag-live')].map(t => t.closest('.acct').dataset.acct).sort().join()`)) === "acct-demo-stock,main");
	check("other used accounts show 'used … ago'", /used 2\d min ago$/.test(await usedText("acct-demo-low")), JSON.stringify(await usedText("acct-demo-low")));
	check("never-used accounts show neither", !/In use|used /.test(await usedText("acct-demo-empty")));
	await navigate();
	check("sort choice remembered after reload", JSON.stringify(await pressedSort()) === '["recent"]', JSON.stringify(await pressedSort()));
	check("sorted order restored after reload", JSON.stringify(await evalJs(rows())) === JSON.stringify(RECENT_ORDER), JSON.stringify(await evalJs(rows())));
	await sortBy("use");
	await navigate();
	check("a new sort ('use') is remembered after reload too", JSON.stringify(await pressedSort()) === '["use"]', JSON.stringify(await pressedSort()));
	// Sorts that lost their button open as 'Use first': runout (oldest name), least and name (Nov 28 local build).
	for (const old of ["runout", "least", "name"]) {
		await evalJs(`localStorage.setItem("sort", "${old}")`);
		await navigate();
		check(`a saved '${old}' opens as 'Use first'`, JSON.stringify(await pressedSort()) === '["use"]', JSON.stringify(await pressedSort()));
	}
	await sortBy("quota");
	await evalJs(`(() => { const c = document.getElementById('hide-no-plan'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
	await sleep(100);
	check("hide-no-plan keeps only the three accounts with plans", JSON.stringify(await evalJs(rows())) === JSON.stringify(QUOTA_ORDER.slice(0, 3)), JSON.stringify(await evalJs(rows())));
	check("summary strip still totals all accounts", (await evalJs(`document.getElementById('summary').textContent`)).includes("2 ready · 1 low"));
	await navigate();
	check("hide-no-plan remembered after reload", (await evalJs(`document.getElementById('hide-no-plan').checked`)) === true);
	await evalJs(`(() => { const c = document.getElementById('hide-no-plan'); c.checked = false; c.dispatchEvent(new Event('change')); })()`);

	/* 3. chart range + keyboard readout */
	await evalJs(`document.querySelector('[data-acct="main"] .row').click()`);
	check("'Today' selected by default", await evalJs(`!!document.querySelector('#acct-body-main [data-range="day"][aria-pressed="true"]')`));
	await evalJs(`document.querySelector('#acct-body-main [data-range="week"]').click()`);
	await sleep(150);
	check("chart switches to 7 days", (await evalJs(`document.querySelector('[data-acct="main"] .chart').dataset.range`)) === "week");
	check("'7 days' button shows pressed", await evalJs(`!!document.querySelector('#acct-body-main [data-range="week"][aria-pressed="true"]')`));
	await evalJs(`document.querySelector('[data-acct="main"] .chart svg').focus()`);
	// In headless the page never has window focus, so element.focus() sets activeElement but
	// fires no focus events; on a real focused window focusin fires by itself. Replay it here.
	await evalJs(`document.querySelector('[data-acct="main"] .chart svg').dispatchEvent(new FocusEvent('focusin', { bubbles: true }))`);
	const focusState = await evalJs(`(() => { const el = document.querySelector('[data-acct="main"] .chart'); const g = el.querySelector('.chart-cursor'); return [g?.getAttribute('visibility'), el.dataset.t]; })()`);
	check("focusing the chart shows the readout", focusState[0] === "visible" && !!focusState[1], JSON.stringify(focusState));
	const t0 = Number(focusState[1]);
	await evalJs(`document.querySelector('[data-acct="main"] .chart svg').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
	const t1 = Number(await evalJs(`document.querySelector('[data-acct="main"] .chart').dataset.t`));
	check("ArrowLeft moves the readout earlier", t1 < t0, `${t0} -> ${t1}`);
	const tip = await evalJs(`document.querySelector('[data-acct="main"] .chart-cursor').textContent`);
	check("readout shows time and % values", /\d{1,2}:\d{2}/.test(tip) && /%/.test(tip), JSON.stringify(tip.slice(0, 80)));
	await evalJs(`document.querySelector('[data-acct="main"] .chart svg').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
	check("Escape hides the readout", (await evalJs(`document.querySelector('[data-acct="main"] .chart-cursor').getAttribute('visibility')`)) === "hidden");
	await evalJs(`document.querySelector('[data-acct="main"] .chart').dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 10, bubbles: true }))`);
	check("hovering the chart shows the readout too", (await evalJs(`document.querySelector('[data-acct="main"] .chart-cursor').getAttribute('visibility')`)) === "visible");
	await evalJs(`document.querySelector('[data-acct="main"] .chart').dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`);
	check("leaving the chart hides the readout", (await evalJs(`document.querySelector('[data-acct="main"] .chart-cursor').getAttribute('visibility')`)) === "hidden");
	await evalJs(`document.querySelector('#acct-body-main [data-range="day"]').click()`);
	await evalJs(`document.querySelector('[data-acct="main"] .chart svg').blur()`);

	/* 4. nicknames */
	await evalJs(`document.querySelector('[data-acct="acct-demo-low"] .row').click()`);
	await evalJs(`document.querySelector('[data-acct="acct-demo-low"] [data-rename]').click()`);
	check("rename editor opens focused", await evalJs(`document.activeElement?.classList.contains('rename-input')`));
	await evalJs(`(() => { const i = document.querySelector('.rename-input'); i.value = 'Mira the Burner'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
	await waitFor(`document.querySelector('[data-acct="acct-demo-low"] .row-name span')?.textContent === 'Mira the Burner'`, "nickname to appear");
	check("editor closes after saving", await evalJs(`!document.querySelector('.rename-input')`));
	check("label save raises a success toast", await evalJs(`!!document.querySelector('.zca-toast.zca-kind-success')`));
	await evalJs(`document.getElementById('refresh').click()`);
	await waitFor(`!document.getElementById('refresh').disabled`, "refresh to finish", 15_000);
	check("nickname persists across refresh", (await evalJs(`document.querySelector('[data-acct="acct-demo-low"] .row-name span')?.textContent`)) === "Mira the Burner");
	check("original name kept as title", (await evalJs(`document.querySelector('[data-acct="acct-demo-low"] .row-name span')?.getAttribute('title')`)) === "Mira Low");
	await evalJs(`document.getElementById('tab-btn-connect').click()`);
	const connName = await evalJs(`document.querySelector('#connect-list [data-acct="acct-demo-low"]').textContent`);
	check("Connect card shows 'ZCode · <nickname>'", connName.includes("ZCode · Mira the Burner"));
	// Connect: sample the button's motion state until the morph has cycled back
	// to idle — only then does the app reload and re-render the card.
	const morph = await evalJs(`(async () => {
		const btn = document.querySelector('#connect-list [data-acct="acct-demo-low"] [data-act="connect"]');
		const seen = [];
		const t0 = Date.now();
		btn.click();
		while (Date.now() - t0 < 5000) {
			const s = btn.dataset.mState || "";
			if (seen[seen.length - 1] !== s) seen.push(s);
			if (s === "idle" && seen.includes("done")) break;
			if (!btn.isConnected) break; // card re-rendered
			await new Promise((r) => setTimeout(r, 50));
		}
		return seen;
	})()`);
	check("connect button runs loading → check → idle", morph.includes("loading") && morph.includes("done") && morph.includes("idle"), JSON.stringify(morph));
	await waitFor(`document.querySelector('#connect-list [data-acct="acct-demo-low"] .conn-t3-text')?.textContent === 'Connected'`, "connect to finish");
	check("T3 status shows 'Connected' after connect", true);
	check("connect raises a success toast", await evalJs(`!!document.querySelector('.zca-toast.zca-kind-success')`));
	await evalJs(`document.querySelector('#connect-list [data-acct="acct-demo-low"] [data-act="disconnect"]').click()`);
	await waitFor(`document.querySelector('#connect-list [data-acct="acct-demo-low"] .conn-t3-text')?.textContent === 'Not in T3 Code'`, "disconnect to finish");
	check("disconnect raises an info toast", await evalJs(`!!document.querySelector('.zca-toast.zca-kind-info')`));
	// ZCode · Auto: a card above the accounts, connected in the demo, with its switch log.
	const autoText = () => evalJs(`document.querySelector('#auto-card .conn-t3-text')?.textContent ?? ""`);
	check("the Auto card sits above the account cards", await evalJs(`(() => { const a = document.getElementById('auto-card'), l = document.getElementById('connect-list'); return !!a.querySelector('.card') && !!(a.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING); })()`));
	check("the Auto card shows it is connected", (await autoText()) === "Connected", await autoText());
	await evalJs(`document.querySelector('#auto-card details').open = true`);
	const autoLog = await evalJs(`[...document.querySelectorAll('#auto-card .auto-log li')].map(li => li.textContent)`);
	check("the switch log names accounts, newest first", autoLog.length === 3 && /New chat on Stock B_First/.test(autoLog[0]) && /Mira the Burner used up\. Next chats go to Stock B_First/.test(autoLog[1]) /* the nickname set above */, JSON.stringify(autoLog));
	await evalJs(`document.querySelector('#auto-card [data-act="auto-disconnect"]').click()`);
	await waitFor(`document.querySelector('#auto-card .conn-t3-text')?.textContent === 'Not in T3 Code'`, "Auto disconnect to finish");
	check("Disconnect turns Auto off, with a Connect button back", await evalJs(`!!document.querySelector('#auto-card [data-act="auto-connect"]')`));
	await waitFor(`document.activeElement?.dataset?.act === 'auto-connect'`, "focus on the new Connect button", 2500).catch(() => {});
	check("keyboard focus moves to the new Connect button", (await evalJs(`document.activeElement?.dataset?.act ?? document.activeElement?.tagName`)) === "auto-connect", await evalJs(`document.activeElement?.dataset?.act ?? document.activeElement?.tagName`));
	check("an open switch log stays open across the rebuild", await evalJs(`!!document.querySelector('#auto-card details[open]')`));
	await evalJs(`document.querySelector('#auto-card [data-act="auto-connect"]').click()`);
	await waitFor(`document.querySelector('#auto-card .conn-t3-text')?.textContent === 'Connected'`, "Auto connect to finish");
	check("Connect turns Auto back on", true);
	await evalJs(`document.getElementById('tab-btn-accounts').click()`);
	await evalJs(`document.querySelector('[data-acct="acct-demo-low"] [data-rename]').click()`);
	await evalJs(`(() => { const i = document.querySelector('.rename-input'); i.value = ''; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
	await waitFor(`document.querySelector('[data-acct="acct-demo-low"] .row-name span')?.textContent === 'Mira Low'`, "original name to come back");
	check("clearing the nickname restores the original name", true);

	/* 5. settings (gear button; the countdown is gone) */
	check("no refresh countdown on the main page", await evalJs(`!document.getElementById('countdown') && !/next refresh/.test(document.querySelector('.topbar').textContent)`));
	await evalJs(`document.getElementById('settings-btn').click()`);
	// Settings cross-fades in like a tab, so the old panel is gone only once its fade ends.
	await waitFor(`!document.getElementById('tab-settings').hidden && document.getElementById('tab-accounts').hidden`, "Settings to replace the Accounts panel");
	check("gear opens Settings and shows as pressed", await evalJs(`document.getElementById('settings-btn').getAttribute('aria-pressed') === 'true'`));
	check("no tab reads as selected while Settings is open", await evalJs(`![...document.querySelectorAll('.tab')].some(t => t.getAttribute('aria-selected') === 'true')`));
	check("the tab underline hides while Settings is open", await evalJs(`getComputedStyle(document.querySelector('.zca-tab-indicator')).opacity === '0'`));
	const pressedSet = (k) => evalJs(`[...document.querySelectorAll('#settings-form [data-set="${k}"][aria-pressed="true"]')].map(b => b.dataset.val).join()`);
	check("defaults: keep in tray, refresh every 1 min, Low below 20%", (await pressedSet("closeToTray")) === "true" && (await pressedSet("refreshSec")) === "60" && (await pressedSet("lowPct")) === "20", [await pressedSet("closeToTray"), await pressedSet("refreshSec"), await pressedSet("lowPct")].join(" / "));
	check("defaults: Start with Windows off, Connect new accounts on", await evalJs(`!document.querySelector('[data-set="startWithWindows"]').checked && document.querySelector('[data-set="autoConnect"]').checked`));
	await evalJs(`document.querySelector('#settings-form [data-set="refreshSec"][data-val="300"]').click()`);
	await waitFor(`document.getElementById('settings-status').textContent === 'Saved.'`, "the refresh setting to save");
	check("choosing 5 min saves and shows as pressed", (await pressedSet("refreshSec")) === "300");
	await evalJs(`document.querySelector('#settings-form [data-set="autoConnect"]').click()`);
	await waitFor(`document.getElementById('settings-status').textContent === 'Saved.'`, "the checkbox to save");
	const saved = await evalJs(`fetch('/api/settings', { headers: { 'x-app-token': window.ZCA_TOKEN } }).then(r => r.json())`);
	check("the server keeps the settings", saved.refreshSec === 300 && saved.autoConnect === false, JSON.stringify(saved));
	await navigate(); // lands on #accounts
	await evalJs(`document.getElementById('settings-btn').click()`);
	await waitFor(`document.querySelector('#settings-form [data-set="refreshSec"][data-val="300"]').getAttribute('aria-pressed') === 'true'`, "saved settings after reload");
	check("settings survive a reload", true);
	await evalJs(`document.querySelector('#settings-form [data-set="refreshSec"][data-val="60"]').click()`);
	await waitFor(`document.querySelector('#settings-form [data-set="refreshSec"][data-val="60"]').getAttribute('aria-pressed') === 'true'`, "refresh back to 1 min");
	await evalJs(`document.querySelector('#settings-form [data-set="autoConnect"]').click()`);
	await waitFor(`document.querySelector('[data-set="autoConnect"]').checked`, "autoConnect back on");
	await evalJs(`document.getElementById('settings-btn').click()`);
	await waitFor(`!document.getElementById('tab-accounts').hidden && document.getElementById('tab-settings').hidden`, "the Accounts panel to come back");
	check("gear again goes back to the last tab", await evalJs(`document.getElementById('settings-btn').getAttribute('aria-pressed') === 'false' && document.getElementById('tab-btn-accounts').getAttribute('aria-selected') === 'true'`));
	check("the tab underline is back under Accounts", await evalJs(`getComputedStyle(document.querySelector('.zca-tab-indicator')).opacity !== '0'`));
	await evalJs(`document.getElementById('refresh').click()`);
	await waitFor(`!document.getElementById('refresh').disabled`, "manual refresh to finish", 15_000);
	check("manual refresh still works", true);

	/* 6. existing flows */
	// Fresh 60 s read window: the reload below restarts the next-read schedule so
	// it can't re-render rows in the middle of this section's checks.
	await navigate(); // rows start closed after a reload
	// Wait on the row's state, then measure the height only while the page draws frames: Windows can
	// mark the invisible headless window as covered, which freezes CSS transitions (the old flaky wait).
	const mainRow = `document.querySelector('[data-acct="main"] .row')`;
	const mainBody = `document.getElementById('acct-body-main')`;
	await evalJs(`${mainRow}.click()`);
	await waitFor(`${mainBody}.classList.contains('zca-open') && ${mainRow}.getAttribute('aria-expanded') === 'true'
		&& ${mainBody}.querySelector('.body-pad').children.length > 0`, "main to open", 2500);
	const open1 = await settledValue(`${mainBody}.getBoundingClientRect().height`, (h) => h > 40);
	await evalJs(`${mainRow}.click()`);
	await waitFor(`!${mainBody}.classList.contains('zca-open') && ${mainRow}.getAttribute('aria-expanded') === 'false'`, "main to close", 2500);
	check("expand/collapse still works (grid-rows height)", open1 === null || open1 > 40, open1 === null ? notDrawing : `${open1}`);
	await evalJs(`document.getElementById('tab-btn-connect').click()`);
	await evalJs(`[...document.querySelectorAll('#connect-list details')].forEach(d => d.open = true)`);
	await evalJs(`document.querySelector('#connect-list [data-copy]').click()`);
	await sleep(400);
	check("copy button reacts", ["Copied", "Copy failed"].includes(await evalJs(`document.querySelector('#connect-list [data-copy]').textContent`)));
	check("the ~/.zcode account (built-in ZCode provider) has a Disconnect button like any other", await evalJs(`!!document.querySelector('#connect-list [data-acct="main"] [data-act="disconnect"]')`));
	await evalJs(`document.getElementById('tab-btn-accounts').click()`);
	await evalJs(`document.querySelector('[data-acct="acct-demo-dup"] .row').click()`);
	await evalJs(`document.querySelector('[data-acct="acct-demo-dup"] [data-act="remove"]').click()`);
	check("remove arms with a second click needed", (await evalJs(`document.querySelector('[data-acct="acct-demo-dup"] [data-act="remove"]')?.textContent`)) === "Confirm remove");
	await evalJs(`document.querySelector('[data-acct="acct-demo-dup"] [data-act="remove"]').click()`);
	await waitFor(`![...document.querySelectorAll('#acct-list .acct')].some(s => s.dataset.acct === 'acct-demo-dup')`, "the duplicate row to disappear", 15_000);
	check("two-step remove deletes the account", true);
	check("remove raises a success toast", await evalJs(`!!document.querySelector('.zca-toast.zca-kind-success')`));

	/* 7. motion: error toast + dialog guard + sliding indicator */
	// Force a failing call through the real UI. Every account is removable now,
	// so the demo server never refuses — fetch is stubbed to refuse this one
	// remove instead, and the app's own click handling walks its error path
	// exactly as it would with a real refusal. The remove button is injected
	// into main's (closed) detail body.
	await evalJs(`(() => {
		const realFetch = window.fetch;
		window.__zcaRealFetch = realFetch;
		window.fetch = (input, init) => {
			const url = String(typeof input === "string" ? input : input?.url ?? "");
			if (url.includes("/api/remove?key=main")) {
				return Promise.resolve(new Response(JSON.stringify({ error: "refused for the test" }), { status: 500, headers: { "Content-Type": "application/json" } }));
			}
			return realFetch(input, init);
		};
	})()`);
	await evalJs(`(() => {
		const pad = document.querySelector('[data-acct="main"] .body-pad');
		pad.insertAdjacentHTML('beforeend', '<div class="actions"><button class="btn btn-danger" type="button" data-act="remove" data-key="main">Remove</button></div>');
	})()`);
	await evalJs(`document.querySelector('[data-acct="main"] [data-act="remove"]').click()`);
	check("remove arms with a second click needed", (await evalJs(`document.querySelector('[data-acct="main"] [data-act="remove"]').textContent`)) === "Confirm remove");
	await evalJs(`document.querySelector('[data-acct="main"] [data-act="remove"]').click()`);
	await waitFor(`!!document.querySelector('.zca-toast.zca-kind-error')`, "the refused remove to show an error toast", 6000);
	check("refused action raises an error toast (role=alert)", (await evalJs(`document.querySelector('.zca-toast.zca-kind-error').getAttribute('role')`)) === "alert");
	await waitFor(`!document.querySelector('.zca-toast')`, "the error toast to close", 8000);
	// Restore the real fetch and take the injected button back out.
	await evalJs(`(() => {
		window.fetch = window.__zcaRealFetch;
		delete window.__zcaRealFetch;
		document.querySelector('[data-acct="main"] [data-act="remove"]')?.closest('.actions')?.remove();
	})()`);

	// The sliding indicator must end up under the active tab.
	await evalJs(`document.getElementById('tab-btn-add').click()`);
	const indOff = await settledValue(`(() => {
		const i = document.querySelector('.zca-tab-indicator').getBoundingClientRect();
		const t = document.querySelector('[aria-selected="true"]').getBoundingClientRect();
		return [Math.abs(i.left - t.left), Math.abs(i.width - t.width)];
	})()`, (o) => o[0] < 2 && o[1] < 2, 1500); // 200 ms slide
	check("tab indicator ends under the active tab", indOff === null || (indOff[0] < 2 && indOff[1] < 2), indOff === null ? notDrawing : JSON.stringify(indOff));
	await evalJs(`document.getElementById('tab-btn-accounts').click()`);
	await sleep(300);

	/* 8. prefers-reduced-motion: reduce */
	await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
	await navigate();
	await sleep(500); // stagger settle (opacity-only under reduce)
	// The stagger's fill holds an interpolated identity matrix after finishing;
	// what matters is that the translation components are zero.
	const stagR = await evalJs(`[...document.querySelectorAll('#acct-list .acct')].map(s => {
		const m = /matrix\\(([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+)\\)/.exec(getComputedStyle(s).transform) || [];
		return m.length ? Math.abs(parseFloat(m[5])) + Math.abs(parseFloat(m[6])) : 0;
	}).join('|')`);
	check("reduced motion: rows never translated on load", stagR.split("|").every((v) => Number(v) < 0.5), stagR);
	await evalJs(`document.querySelector('[data-acct="main"] .row').click()`);
	await waitFor(`document.getElementById('acct-body-main').classList.contains('zca-open')`, "reduced expand to open", 2500);
	const openR = await settledValue(`document.getElementById('acct-body-main').getBoundingClientRect().height`, (h) => h > 40);
	check("reduced motion: expand still opens, without movement", openR === null || openR > 40, openR === null ? notDrawing : `${openR}`);
	await evalJs(`document.getElementById('tab-btn-connect').click()`);
	await sleep(200);
	const indR = await evalJs(`(() => {
		const i = document.querySelector('.zca-tab-indicator').getBoundingClientRect();
		const t = document.querySelector('[aria-selected="true"]').getBoundingClientRect();
		return Math.abs(i.left - t.left) + Math.abs(i.width - t.width);
	})()`);
	check("reduced motion: indicator still placed under the active tab", indR < 2, String(indR));
	// Back to Accounts: a hidden panel reports transform "none" for its bars,
	// so the settle check below needs the list rendered.
	await evalJs(`document.getElementById('tab-btn-accounts').click()`);
	await sleep(300); // cross-fade settle
	await evalJs(`document.getElementById('refresh').click()`);
	await waitFor(`!document.getElementById('refresh').disabled`, "reduced-motion refresh to finish", 15_000);
	// setNumber strips its aria-label once the swap settles and setBar's target
	// lands one rAF after the render — poll for both instead of fixed sleeps.
	await waitFor(`document.querySelectorAll('.num[aria-label]').length === 0`, "reduced figures to settle", 2500);
	check("reduced motion: figures settle after refresh", true);
	await waitFor(`Array.from(document.querySelectorAll('.bar > i[data-frac]')).every(f => {
		const m = /matrix\\(([-\\d.]+),/.exec(getComputedStyle(f).transform) || [];
		return Math.abs(parseFloat(m[1]) - parseFloat(f.dataset.frac)) < 0.02;
	})`, "reduced bars to settle", 2500);
	check("reduced motion: bars settle at their fractions", true);
	await cdp.send("Emulation.setEmulatedMedia", { features: [] });
	await evalJs(`document.getElementById('tab-btn-add').click()`);
	await evalJs(`document.getElementById('login-start').click()`);
	await waitFor(`!document.getElementById('login-panel').hidden && !!document.getElementById('login-url').textContent`, "sign-in to start");
	check("sign-in shows the authorize link", (await evalJs(`document.getElementById('login-url').textContent`)).startsWith("https://chat.z.ai/api/oauth/authorize"));
	const openLabels = () => evalJs(`[document.getElementById('login-open').textContent, document.getElementById('login-private').textContent]`);
	check("open buttons are named after the browser", JSON.stringify(await openLabels()) === '["Open in Chrome","Open in Chrome incognito"]', JSON.stringify(await openLabels()));
	check("step 2 names the private button by its label", (await evalJs(`document.getElementById('login-step-private').textContent`)).includes("use Open in Chrome incognito instead"));
	await evalJs(`document.getElementById('login-private').click()`);
	await waitFor(`document.getElementById('login-msg').textContent.startsWith('Opened in Chrome incognito')`, "private window to open");
	check("private open says where it opened", true);
	await evalJs(`document.getElementById('login-open').click()`);
	await waitFor(`/^Opened in Chrome\\. /.test(document.getElementById('login-msg').textContent)`, "normal window to open");
	check("the two buttons keep different names after clicks", JSON.stringify(await openLabels()) === '["Open in Chrome","Open in Chrome incognito"]', JSON.stringify(await openLabels()));
	await evalJs(`document.getElementById('login-cancel').click()`);
	await waitFor(`document.getElementById('login-msg').textContent.includes('cancelled')`, "sign-in to cancel");
	check("sign-in cancels", true);
	// Every tab is in the page (hidden ones too), so this covers all of the app's text, tooltips and screen-reader labels.
	const dashes = await evalJs(`(() => {
		const bad = /[\\u2014\\u2013\\u201C\\u201D\\u2018\\u2019]/;
		const out = [];
		if (bad.test(document.body.textContent)) out.push("text: " + document.body.textContent.match(new RegExp(".{0,40}" + bad.source + ".{0,20}"))?.[0]);
		for (const el of document.querySelectorAll("[title], [aria-label], [placeholder], [alt]")) for (const a of ["title", "aria-label", "placeholder", "alt"]) if (bad.test(el.getAttribute(a) ?? "")) out.push(a + ": " + el.getAttribute(a));
		if (bad.test(document.title)) out.push("page title: " + document.title);
		return out;
	})()`);
	check("no em dashes, en dashes or curly quotes anywhere on screen", dashes.length === 0, dashes.join(" | "));

	/* 9. empty state: /api/accounts with zero accounts, stubbed per navigation via the hash */
	await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
	if (location.hash.includes("empty=1")) {
		const realFetch = window.fetch;
		window.fetch = (input, init) => {
			const url = String(typeof input === "string" ? input : input?.url ?? "");
			if (url.includes("/api/accounts")) {
				return Promise.resolve(new Response(JSON.stringify({ accounts: [], history: {}, connect: {}, at: Date.now(), demo: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
			}
			return realFetch(input, init);
		};
	}
` });
	// A hash-only URL change would be a same-document navigation, so go through
	// about:blank to get a fresh document for the stub to apply to.
	const blank = cdp.once("Page.loadEventFired"); // listen first: about:blank can finish loading before navigate returns
	await cdp.send("Page.navigate", { url: "about:blank" });
	await blank;
	const loadedEmpty = cdp.once("Page.loadEventFired");
	await cdp.send("Page.navigate", { url: `http://127.0.0.1:${APP_PORT}/#accounts&empty=1` });
	await loadedEmpty;
	await waitFor(`!!document.querySelector('#acct-list .empty [data-goto="add"]')`, "the empty-state card");
	check("empty list shows 'No accounts yet.' with an Add account button", (await evalJs(`document.querySelector('#acct-list .empty').textContent`)).includes("No accounts yet."));
	await evalJs(`document.querySelector('#acct-list [data-goto="add"]').click()`);
	// The old panel hides only once its cross-fade has finished (motion panels).
	await waitFor(`!document.getElementById('tab-add').hidden && document.getElementById('tab-accounts').hidden`, "the accounts panel to cross-fade away", 2000);
	check("empty card's Add account opens the add tab", true);
	check("summary strip still counts zero accounts", (await evalJs(`document.getElementById('summary').textContent`)).includes("no accounts yet"));

	/* 10. console + dialogs */
	check("zero console errors", consoleErrors.length === 0, consoleErrors.join(" | ").slice(0, 400));
	check("no alert() dialogs ever opened", dialogCount === 0, `${dialogCount} dialog(s)`);

	/* 11. self-update handover: the copy a restart spawns takes the port while the
	   old window stays open and its page reloads itself, so the handover copy must
	   boot and serve without opening a window of its own. */
	{
		const handoverPort = APP_PORT + 1;
		const handover = spawn(process.execPath, [path.join(HUB, "accounts-app.mjs"), "--no-open"], {
			env: { ...process.env, ZCA_DEMO: "1", ZCA_PORT: String(handoverPort), ZCA_UPDATER_RESTART: "1" },
			stdio: ["ignore", "ignore", "inherit"],
		});
		try {
			let page = "";
			for (let i = 0; i < 50 && !page; i++) {
				try { const r = await fetch(`http://127.0.0.1:${handoverPort}/`); if (r.ok) page = await r.text(); } catch {}
				if (!page) await sleep(200);
			}
			const token = (page.match(/ZCA_TOKEN = "([0-9a-f]+)"/) ?? [])[1];
			const ping = token ? await (await fetch(`http://127.0.0.1:${handoverPort}/api/ping`, { headers: { "x-app-token": token } })).json() : null;
			check("the self-update handover copy boots and serves the handed-over port", ping?.ok === true, page.slice(0, 120));
		} finally {
			handover.kill();
		}
	}

	console.log(failures.length ? `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}` : `\nAll ${passed} smoke checks passed.`);
	process.exitCode = failures.length ? 1 : 0;
} catch (e) {
	console.error("smoke-ui crashed:", e.message);
	process.exitCode = 1;
	} finally {
	try { cdp?.send("Browser.close").catch(() => {}); } catch {}
	try { spawn("taskkill", ["/pid", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
	server.kill();
}

