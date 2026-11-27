/**
 * test-motion.mjs — drives the motion toolkit demo (hub/static/motion-demo.html)
 * in headless Microsoft Edge over the Chrome DevTools Protocol and asserts the
 * final state of every helper. Plain Node (built-in fetch/WebSocket), no deps,
 * no npm installs. Exits 0 when everything passes.
 *
 * Usage:
 *   node hub/tools/test-motion.mjs                 # assertions only
 *   node hub/tools/test-motion.mjs --shots <dir>   # also save light/dark/static
 *                                                  # PNGs + mid-animation frames
 *
 * Passes:
 *   A  normal motion   — tabs slide, numbers/bars refresh, expand, connect
 *                        (spinner→check→idle, width stable), toasts, dissolve
 *   B  reduced motion  — emulated prefers-reduced-motion: no movement,
 *                        instant/opacity-only states
 *   C  static capture  — ?static: everything final immediately, no animations
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO = path.join(HERE, "..", "static", "motion-demo.html");
const DEMO_URL = pathToFileURL(DEMO).href;
const EDGE = [
	"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
	"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find(existsSync);
if (!EDGE) throw new Error("Microsoft Edge not found");

const args = process.argv.slice(2);
const shotsDir = args.includes("--shots")
	? path.resolve(args[args.indexOf("--shots") + 1] || "docs/screens/3-motion-kit")
	: null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function ok(cond, label) {
	console.log((cond ? "  ok    " : "  FAIL  ") + label);
	if (!cond) failures++;
}
function section(name) { console.log("\n[" + name + "]"); }

/* ---------- minimal CDP client ---------- */

class CDP {
	constructor(ws) {
		this.ws = ws;
		this.nextId = 0;
		this.pending = new Map();
		this.handlers = new Map();
		ws.addEventListener("message", (e) => this.onMessage(String(e.data)));
	}
	onMessage(data) {
		const msg = JSON.parse(data);
		if (msg.id && this.pending.has(msg.id)) {
			const { resolve, reject } = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			msg.error ? reject(new Error(msg.method + ": " + msg.error.message)) : resolve(msg.result);
		} else if (msg.method) {
			for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
		}
	}
	static async connect(wsUrl) {
		const ws = new WebSocket(wsUrl);
		await new Promise((resolve, reject) => {
			ws.addEventListener("open", resolve, { once: true });
			ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
		});
		return new CDP(ws);
	}
	send(method, params = {}) {
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}
	on(method, fn) {
		if (!this.handlers.has(method)) this.handlers.set(method, []);
		this.handlers.get(method).push(fn);
	}
	close() { try { this.ws.close(); } catch {} }
}

async function startEdge(port, profile) {
	const proc = spawn(EDGE, [
		"--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${profile}`,
		"--window-size=480,900",
		"about:blank",
	], { stdio: "ignore" });
	for (let i = 0; i < 60; i++) {
		try {
			const r = await fetch(`http://127.0.0.1:${port}/json/version`);
			if (r.ok) return proc;
		} catch {}
		await sleep(100);
	}
	try { spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
	throw new Error("Edge did not expose CDP on port " + port);
}

function killEdge(proc) {
	try { spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
	try { proc.kill(); } catch {}
}

async function connectPage(port) {
	const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
	const page = list.find((t) => t.type === "page") || list[0];
	const cdp = await CDP.connect(page.webSocketDebuggerUrl);
	await cdp.send("Page.enable");
	await cdp.send("Runtime.enable");
	await cdp.send("Log.enable");
	return cdp;
}

async function ev(cdp, expression) {
	const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
	if (r.exceptionDetails) {
		throw new Error("eval failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
	}
	return r.result?.value;
}

/** Poll until the expression is truthy (throws swallowed while navigating). */
async function waitFor(cdp, expression, timeoutMs = 5000, pollMs = 50) {
	const t0 = Date.now();
	while (Date.now() - t0 < timeoutMs) {
		try { if (await ev(cdp, expression)) return true; } catch {}
		await sleep(pollMs);
	}
	return false;
}

async function goto(cdp, url) {
	await cdp.send("Page.navigate", { url });
	return waitFor(cdp, "document.readyState === 'complete' && !!window.zcaMotion");
}

async function snap(cdp, file) {
	const r = await cdp.send("Page.captureScreenshot", { format: "png" });
	writeFileSync(file, Buffer.from(r.data, "base64"));
	console.log("  saved " + file);
}

/* ---------- shared expressions ---------- */

const X = {
	numsOk: () => `Array.from(document.querySelectorAll('.acct')).every(r => {
		const n = r.querySelector('.num');
		return n.textContent === (n.dataset.target ?? n.textContent);
	})`,
	barsOk: () => `Array.from(document.querySelectorAll('.barfill')).every(f => {
		const m = /matrix\\(([-\\d.]+),/.exec(getComputedStyle(f).transform) || [];
		return Math.abs(parseFloat(m[1]) - parseFloat(f.dataset.frac)) < 0.02;
	})`,
	toastVisible: () => `!!document.querySelector('.zca-toast')`,
	toastGone: () => `!document.querySelector('.zca-toast')`,
};

/* ---------- main ---------- */

const port = 10000 + Math.floor(Math.random() * 40000);
const profile = path.join(os.tmpdir(), "zca-motion-test-" + Date.now());
mkdirSync(profile, { recursive: true });
let proc = null;
const errors = [];
let cdp = null;

try {
	section("edge");
	proc = await startEdge(port, profile);
	cdp = await connectPage(port);
	cdp.on("Runtime.exceptionThrown", (p) =>
		errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "exception"));
	cdp.on("Runtime.consoleAPICalled", (p) => {
		if (p.type === "error") errors.push(p.args.map((a) => a.value ?? a.description ?? "").join(" "));
	});
	cdp.on("Log.entryAdded", (p) => { if (p.entry.level === "error") errors.push(p.entry.text); });
	console.log("  headless Edge on CDP port " + port);
	ok(existsSync(DEMO), "demo page exists: " + DEMO);

	/* ============ pass A: normal motion ============ */
	section("pass A — normal motion (light)");
	ok(await goto(cdp, DEMO_URL), "demo loads with zcaMotion");
	await sleep(700); // initial stagger (6×40ms + 200ms) settles

	ok(await ev(cdp, `Array.from(document.querySelectorAll('.acct')).every(r => getComputedStyle(r).opacity === '1')`),
		"rows visible after stagger (opacity 1)");
	ok(await ev(cdp, `document.querySelector('.zca-tab-indicator')?.style.transform.includes('translateX')`),
		"tab indicator placed on init");

	// --- tabs slide + panels cross-fade
	const ind0 = await ev(cdp, `getComputedStyle(document.querySelector('.zca-tab-indicator')).transform`);
	await ev(cdp, `document.querySelector('[data-tab=add]').click()`);
	await sleep(420);
	const ind1 = await ev(cdp, `getComputedStyle(document.querySelector('.zca-tab-indicator')).transform`);
	ok(ind0 !== ind1 && ind1 !== "none", "indicator slid to the active tab (" + ind1.slice(0, 32) + "…)");
	ok(await ev(cdp, `!document.getElementById('panel-add').hidden && document.getElementById('panel-accounts').hidden`),
		"panel switched (cross-fade settled)");
	ok(await ev(cdp, `getComputedStyle(document.getElementById('panel-add')).opacity === '1'`),
		"incoming panel fully faded in");
	await ev(cdp, `document.querySelector('[data-tab=accounts]').click()`);
	await sleep(420);

	// --- expand / collapse (card resize)
	const hBefore = await ev(cdp, `document.querySelector('.acct .exp').getBoundingClientRect().height`);
	await ev(cdp, `document.querySelector('.acct .exp-btn').click()`);
	await sleep(420);
	const hOpen = await ev(cdp, `document.querySelector('.acct .exp').classList.contains('zca-open')
		&& document.querySelector('.acct .exp').getBoundingClientRect().height`);
	ok(hBefore < 2, "collapsed region height ≈ 0 (" + hBefore + "px)");
	ok(hOpen > 10, "expanded region height > 0 and marked open (" + hOpen + "px)");
	await ev(cdp, `document.querySelector('.acct .exp-btn').click()`);
	await sleep(420);
	ok(await ev(cdp, `!document.querySelector('.acct .exp').classList.contains('zca-open')
		&& document.querySelector('.acct .exp').getBoundingClientRect().height < 2`),
		"collapsed back to 0");

	// --- refresh: spin, numbers, bars, toast
	const spinWhile = await ev(cdp, `document.getElementById('refresh').click(),
		document.getElementById('refresh-ic').getAnimations().some(a => a.playState === 'running')`);
	ok(spinWhile, "refresh icon spins while loading");
	// Deterministic waits: the demo's numbers swap ~840 ms after the click
	// (600 ms spin + 240 ms wind-down), so poll instead of a fixed sleep.
	ok(await waitFor(cdp, X.numsOk(), 3000), "number text equals the new target (only digits changed)");
	ok(await waitFor(cdp, X.barsOk(), 3000), "bar transform scaleX equals the new fraction");
	ok(await waitFor(cdp, `document.getElementById('refresh-ic').getAnimations().length === 0
		&& getComputedStyle(document.getElementById('refresh-ic')).transform === 'none'`, 1500),
		"refresh spin finishes its turn and leaves no transform");
	ok(await waitFor(cdp, X.toastVisible()
		+ ` && document.querySelector('.zca-toast').textContent === 'Accounts refreshed'`, 3000),
		"refresh toast appeared");
	ok(await waitFor(cdp, X.toastGone(), 6000), "refresh toast auto-closed");

	// --- connect: spinner → check → idle, width never jumps
	// (polled from Node: headless Edge throttles page-side timers)
	const w0 = await ev(cdp, `document.querySelector('.cn-btn').offsetWidth`);
	await ev(cdp, `document.querySelector('.cn-btn').click()`);
	const seq = [];
	let wLoading = -1;
	{
		const t0 = Date.now();
		while (Date.now() - t0 < 4000) {
			const s = await ev(cdp, `document.querySelector('.cn-btn').dataset.mState`);
			if (!seq.length || seq[seq.length - 1] !== s) seq.push(s);
			if (s === "loading" && wLoading < 0) {
				wLoading = await ev(cdp, `document.querySelector('.cn-btn').offsetWidth`);
			}
			if (s === "idle" && seq.length > 1) break;
			await sleep(60);
		}
	}
	const wEnd = await ev(cdp, `document.querySelector('.cn-btn').offsetWidth`);
	ok(seq.join("→").includes("loading→done→idle"), "button state sequence " + JSON.stringify(seq));
	ok(wLoading === w0 && wEnd === w0, "button width stable across states (" + w0 + "px)");
	ok(await ev(cdp, `!!document.querySelector('.cn-btn .zca-btn-ic')`), "icon slot reserved in the button");

	// --- toasts: roles, click-dismiss, max 3 visible
	await ev(cdp, `document.getElementById('toast-info').click()`);
	await ev(cdp, `document.getElementById('toast-success').click()`);
	await ev(cdp, `document.getElementById('toast-error').click()`);
	await sleep(320);
	ok(await ev(cdp, `document.querySelectorAll('.zca-toast:not([data-zca-closing])').length === 3`),
		"3 toasts visible");
	ok(await ev(cdp, `document.querySelector('.zca-toast.zca-kind-error').getAttribute('role') === 'alert'
		&& document.querySelector('.zca-toast.zca-kind-info').getAttribute('role') === 'status'`),
		"error toast is role=alert, others role=status");
	await ev(cdp, `document.querySelector('.zca-toast.zca-kind-info').click()`);
	ok(await waitFor(cdp, `!document.querySelector('.zca-toast.zca-kind-info')`, 2000),
		"click dismisses a toast");
	for (let i = 0; i < 5; i++) await ev(cdp, `document.getElementById('toast-info').click()`);
	await sleep(120);
	ok(await ev(cdp, `document.querySelectorAll('.zca-toast:not([data-zca-closing])').length <= 3`),
		"stack caps at 3 visible toasts");
	ok(await waitFor(cdp, X.toastGone(), 7000), "all toasts eventually close");

	// --- dissolve: row collapses, blurs, then leaves the DOM
	await ev(cdp, `document.querySelector('.acct[data-name=beta] .rm-btn').click()`);
	ok(await waitFor(cdp, `!document.querySelector('.acct[data-name=beta]')`, 1500),
		"dissolved row removed from the DOM");
	await sleep(400);

	ok(errors.length === 0, "no console errors in pass A" + (errors.length ? " → " + errors.join(" | ").slice(0, 300) : ""));
	errors.length = 0;

	/* ============ pass B: reduced motion ============ */
	section("pass B — prefers-reduced-motion: reduce");
	await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
	ok(await goto(cdp, DEMO_URL), "demo reloads");
	await sleep(300);
	ok(await ev(cdp, `window.zcaMotion.reduced() === true`), "zcaMotion.reduced() is true");
	const stag = await ev(cdp, `Array.from(document.querySelectorAll('.acct')).map(r => {
		const t = getComputedStyle(r).transform;
		if (t === 'none') return '0,0';
		const m = /matrix\\(([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+),\\s*([-\\d.]+)\\)/.exec(t) || [];
		return Math.round(Math.abs(parseFloat(m[5] || 0))) + ',' + Math.round(Math.abs(parseFloat(m[6] || 0)));
	}).join('|')`);
	ok(stag === "0,0|0,0|0,0", "stagger is opacity-only: rows never translated (" + stag + ")");
	await ev(cdp, `document.getElementById('refresh').click()`);
	// Poll for the swap: the demo's 600 ms timer plus the swap's own settle
	// time must not be guessed with a fixed sleep (that was the flaky check).
	ok(await waitFor(cdp, X.numsOk(), 2500), "numbers settle instantly under reduced motion");
	ok(await waitFor(cdp, X.barsOk(), 1500), "bars reach the new fraction");
	await ev(cdp, `document.querySelector('.acct .exp-btn').click()`);
	await sleep(250);
	ok(await ev(cdp, `document.querySelector('.acct .exp').classList.contains('zca-open')
		&& document.querySelector('.acct .exp-body').getBoundingClientRect().height > 10`),
		"expand completes quickly without movement (1ms rows + fade)");
	const spinnerStatic = await ev(cdp, `(async () => {
		const b = document.querySelector('.cn-btn');
		b.click();
		await new Promise(r => setTimeout(r, 60));
		return getComputedStyle(b.querySelector('.zca-spin')).animationName;
	})()`);
	ok(spinnerStatic === "none", "spinner does not rotate under reduced motion (animation-name " + spinnerStatic + ")");
	ok(await waitFor(cdp, `document.querySelector('.cn-btn').dataset.mState === 'idle'`, 4000),
		"button still cycles loading→done→idle");
	ok(await waitFor(cdp, X.toastVisible(), 2000), "toast appears under reduced motion");
	ok(await waitFor(cdp, X.toastGone(), 7000), "toast closes");
	ok(errors.length === 0, "no console errors in pass B" + (errors.length ? " → " + errors.join(" | ").slice(0, 300) : ""));
	errors.length = 0;

	/* ============ pass C: static capture ============ */
	section("pass C — static capture (?static)");
	await cdp.send("Emulation.setEmulatedMedia", { features: [] });
	ok(await goto(cdp, DEMO_URL + "?static"), "demo loads with ?static");
	await sleep(80);
	ok(await ev(cdp, `window.zcaMotion.isStatic() === true`), "zcaMotion.isStatic() is true");
	ok(await ev(cdp, `document.documentElement.hasAttribute('data-m-static')`), "html carries data-m-static");
	ok(await ev(cdp, `Array.from(document.querySelectorAll('.acct')).every(r =>
		getComputedStyle(r).opacity === '1' && getComputedStyle(r).transform === 'none')`),
		"rows render final immediately (no stagger, no offsets)");
	ok(await ev(cdp, `getComputedStyle(document.querySelector('.zca-tab-indicator')).transform !== 'none'`),
		"indicator in final position instantly");
	await ev(cdp, `document.getElementById('refresh').click()`);
	await sleep(120);
	ok(await ev(cdp, X.numsOk()), "numbers final instantly in static mode");
	ok(await ev(cdp, X.barsOk()), "bars final instantly in static mode");
	await ev(cdp, `document.getElementById('toast-info').click()`);
	ok(await ev(cdp, X.toastVisible()), "toast renders instantly");
	await ev(cdp, `document.querySelector('.zca-toast').click()`);
	ok(await waitFor(cdp, X.toastGone(), 1500), "toast dismisses instantly");
	ok(errors.length === 0, "no console errors in pass C" + (errors.length ? " → " + errors.join(" | ").slice(0, 300) : ""));
	errors.length = 0;

	/* ============ screenshots + mid-animation frames ============ */
	if (shotsDir) {
		section("screenshots → " + shotsDir);
		mkdirSync(shotsDir, { recursive: true });
		await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
		await goto(cdp, DEMO_URL);
		await sleep(900);
		await snap(cdp, path.join(shotsDir, "motion-demo-light.png"));
		await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
		await sleep(200);
		await snap(cdp, path.join(shotsDir, "motion-demo-dark.png"));
		await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
		await goto(cdp, DEMO_URL + "?static");
		await sleep(300);
		await snap(cdp, path.join(shotsDir, "motion-demo-static.png"));

		// Mid-animation frames: slow every animation to 15 % via the CDP
		// Animation domain so each captureScreenshot round trip (a few hundred
		// ms) lands mid-flight. Timings below account for the slow-down.
		await cdp.send("Animation.enable");
		await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.15 });

		await goto(cdp, DEMO_URL); // stagger now takes ~2s wall time
		for (let i = 1; i <= 3; i++) await snap(cdp, path.join(shotsDir, `frame-stagger-${i}.png`));
		await sleep(2600);
		await ev(cdp, `document.querySelector('[data-tab=add]').click()`);
		await snap(cdp, path.join(shotsDir, "frame-tabs-1.png"));
		await snap(cdp, path.join(shotsDir, "frame-tabs-2.png"));
		await sleep(2600);
		await ev(cdp, `document.getElementById('toast-success').click()`);
		await snap(cdp, path.join(shotsDir, "frame-toast-1.png"));
		await snap(cdp, path.join(shotsDir, "frame-toast-2.png"));
		await snap(cdp, path.join(shotsDir, "frame-toast-3.png"));
		await sleep(3200);

		// numbers swap is short even slowed: capture it at full speed instead
		await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
		await cdp.send("Animation.disable");
		await ev(cdp, `document.querySelector('[data-tab=accounts]').click()`);
		await sleep(500);
		await ev(cdp, `document.getElementById('refresh').click()`);
		await sleep(640); // the number swap starts ~600 ms after the click
		await snap(cdp, path.join(shotsDir, "frame-numbers-1.png"));
		await snap(cdp, path.join(shotsDir, "frame-numbers-2.png"));
	}
} catch (e) {
	failures++;
	console.error("\nUNEXPECTED: " + (e?.stack || e));
} finally {
	if (cdp) cdp.close();
	if (proc) killEdge(proc);
	await sleep(300);
	try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

console.log("\n" + (failures ? failures + " FAILURE(S)" : "ALL CHECKS PASSED"));
process.exit(failures ? 1 : 0);
