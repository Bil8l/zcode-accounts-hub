/**
 * check-small.mjs: renders every tab in DEMO mode at small window sizes and
 * fails when anything sticks out sideways. Headless Edge won't make a window
 * narrower than ~500 px, so the width is forced with CDP device metrics.
 *
 * It only measures sideways overflow. Overlap and cut-off text need a look at
 * the screenshots, so pass a folder.
 *
 * Usage: node hub/tools/check-small.mjs [outDir]
 *   outDir: also save a full-height PNG per size and view there (optional).
 *   ZCA_SMALL_SIZES="320x500,360x600" overrides the sizes.
 * Exit code 0 = no horizontal overflow anywhere.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (OUT) mkdirSync(OUT, { recursive: true });
const APP_PORT = 47800 + Math.floor(Math.random() * 100);
const CDP_PORT = 49600 + Math.floor(Math.random() * 100);
const SIZES = process.env.ZCA_SMALL_SIZES
	? process.env.ZCA_SMALL_SIZES.split(",").map((s) => s.split("x").map(Number))
	: [[320, 500], [360, 600], [400, 640], [421, 640], [480, 720]];
const VIEWS = [
	["accounts", "#accounts"],
	["accounts-open", "#accounts&expand=main"],
	["add", "#add&login=1"],
	["connect", "#connect"],
	["settings", "#settings"],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Any step that waits on the browser gives up after `ms`, so the cleanup below always runs. */
const within = (promise, ms, what) => Promise.race([promise, sleep(ms).then(() => { throw new Error(`timed out: ${what}`); })]);

let server = null, browser = null, ws = null, id = 0;
const pending = new Map();
const events = new Map();
const send = (method, params = {}) => within(new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }), 15_000, method);
const once = (method) => within(new Promise((r) => events.set(method, r)), 15_000, method);
const evalJs = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;

const problems = [];
try {
	server = spawn(process.execPath, [path.join(HUB, "accounts-app.mjs"), "--no-open"], { env: { ...process.env, ZCA_DEMO: "1", ZCA_PORT: String(APP_PORT) }, stdio: ["ignore", "pipe", "inherit"] });
	await within(new Promise((resolve) => server.stdout.on("data", (d) => String(d).includes("ZCode Accounts on") && resolve())), 10_000, "demo server start");
	const edge = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"].find(existsSync);
	if (!edge) throw new Error("Microsoft Edge not found");
	browser = spawn(edge, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", `--remote-debugging-port=${CDP_PORT}`, "--remote-allow-origins=*", `--user-data-dir=${mkdtempSync(path.join(tmpdir(), "zca-small-"))}`, "about:blank"], { stdio: "ignore" });

	let target = null;
	for (let i = 0; i < 100 && !target; i++) {
		try { target = (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json())).find((t) => t.type === "page"); } catch {}
		if (!target) await sleep(150);
	}
	if (!target) throw new Error("Edge DevTools endpoint never came up");
	ws = new WebSocket(target.webSocketDebuggerUrl);
	await within(new Promise((r, j) => { ws.addEventListener("open", r); ws.addEventListener("error", () => j(new Error("CDP WebSocket failed"))); }), 10_000, "CDP connect");
	ws.addEventListener("message", (ev) => {
		const m = JSON.parse(ev.data);
		if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
		else if (m.method && events.has(m.method)) { const r = events.get(m.method); events.delete(m.method); r(); }
	});
	await send("Page.enable");
	for (const [w, h] of SIZES) {
		await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
		for (const [name, hash] of VIEWS) {
			// about:blank first, so every view is a fresh page load (a hash-only change wouldn't reload).
			let loaded = once("Page.loadEventFired");
			await send("Page.navigate", { url: "about:blank" });
			await loaded;
			loaded = once("Page.loadEventFired");
			await send("Page.navigate", { url: `http://127.0.0.1:${APP_PORT}/${hash}` });
			await loaded;
			await sleep(name === "add" ? 900 : 600);
			// Anything whose right edge passes the viewport, or a page wider than the viewport.
			const r = await evalJs(`(() => {
				const vw = document.documentElement.clientWidth;
				const out = [];
				for (const el of document.querySelectorAll('body *')) {
					if (el.closest('[hidden]') || !el.getClientRects().length) continue;
					const b = el.getBoundingClientRect();
					if (b.width && b.right > vw + 0.5) out.push((el.id ? '#' + el.id : el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).join('.') : '')) + ' right=' + Math.round(b.right));
				}
				return { vw, sw: document.documentElement.scrollWidth, out: out.slice(0, 6) };
			})()`);
			const bad = r.sw > r.vw || r.out.length;
			console.log(`${bad ? "FAIL" : "ok  "} ${w}x${h} ${name.padEnd(13)} page ${r.sw}/${r.vw}px${r.out.length ? "  " + r.out.join(", ") : ""}`);
			if (bad) problems.push(`${w}px ${name}`);
			// Full page height, so an expanded account below the fold is in the picture too.
			if (OUT) writeFileSync(path.join(OUT, `${w}-${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })).data, "base64"));
		}
	}
} catch (e) {
	problems.push("run failed: " + e.message);
	console.error("check-small failed:", e.message);
} finally {
	try { ws?.close(); } catch {}
	if (browser?.pid) await new Promise((r) => (process.platform === "win32" ? execFile("taskkill", ["/pid", String(browser.pid), "/T", "/F"], () => r()) : (browser.kill("SIGKILL"), r())));
	try { server?.kill(); } catch {}
}
console.log(problems.length ? `\nProblems in ${problems.length} view(s): ${problems.join(", ")}` : `\nNo horizontal overflow at ${SIZES.map((s) => s.join("x")).join(", ")}.`);
process.exitCode = problems.length ? 1 : 0;
