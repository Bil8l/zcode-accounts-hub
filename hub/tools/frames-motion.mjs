/**
 * frames-motion.mjs — captures mid-animation frames of the REAL app in DEMO
 * mode (made-up accounts) via the Chrome DevTools Protocol. Every animation is
 * slowed to 15 % playback rate (Animation.setPlaybackRate), so each
 * captureScreenshot round trip lands mid-flight.
 *
 * Usage: node hub/tools/frames-motion.mjs [outDir]
 *   outDir defaults to docs/screens/3-motion.
 * Frames: row expand · tab slide · number change · bar fill · connect
 * spinner · check morph · toast open · remove dissolve.
 * Starts its own demo server on a random port and a throwaway Edge profile —
 * nothing real is touched. Static captures (screenshot.mjs) never see these
 * states: those use the &static guard and render final states only.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.dirname(HERE);
const APP_PORT = 47800 + Math.floor(Math.random() * 150);
const CDP_PORT = 49500 + Math.floor(Math.random() * 150);
const APP_URL = `http://127.0.0.1:${APP_PORT}/#accounts`;
const OUT = path.resolve(process.argv[2] || path.join(HUB, "..", "docs", "screens", "3-motion"));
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
const profile = mkdtempSync(path.join(tmpdir(), "zca-frames-"));
const browser = spawn(edge, [
	"--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
	`--remote-debugging-port=${CDP_PORT}`, "--remote-allow-origins=*",
	`--user-data-dir=${profile}`, "--window-size=480,820", "about:blank",
], { stdio: "ignore" });

let ws;
class Cdp {
	constructor(ws) {
		this.id = 0; this.pending = new Map(); this.listeners = new Map();
		ws.addEventListener("message", (ev) => {
			const m = JSON.parse(ev.data);
			if (m.id && this.pending.has(m.id)) {
				const { resolve, reject } = this.pending.get(m.id);
				this.pending.delete(m.id);
				m.error ? reject(new Error(m.error.message)) : resolve(m.result);
			} else if (m.method) for (const fn of this.listeners.get(m.method) ?? []) fn(m.params);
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
	}
}
const sleepNode = sleep;

try {
	let targets = null;
	for (let i = 0; i < 100 && !targets; i++) {
		try {
			const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
			targets = list.find((t) => t.type === "page");
		} catch {}
		if (!targets) await sleep(150);
	}
	if (!targets) throw new Error("Edge DevTools endpoint never came up");
	ws = new WebSocket(targets.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", () => reject(new Error("CDP WebSocket failed"))); });
	const cdp = new Cdp(ws);
	await cdp.send("Page.enable");
	await cdp.send("Runtime.enable");
	await cdp.send("Animation.enable");
	await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.15 }); // every animation now runs at 15 %

	const evalJs = async (expression) => {
		const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
		if (r.exceptionDetails) throw new Error("page eval failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
		return r.result.value;
	};
	const waitFor = async (expression, timeoutMs = 8000) => {
		const t0 = Date.now();
		for (;;) {
			if (await evalJs(expression).catch(() => false)) return;
			if (Date.now() - t0 > timeoutMs) throw new Error("timeout waiting for: " + expression.slice(0, 120));
			await sleep(60);
		}
	};
	const snap = async (file) => {
		const r = await cdp.send("Page.captureScreenshot", { format: "png" });
		writeFileSync(file, Buffer.from(r.data, "base64"));
		console.log("saved", file);
	};

	mkdirSync(OUT, { recursive: true });
	const loaded = cdp.send("Page.navigate", { url: APP_URL }).then(() => evalJs("document.readyState"));
	await evalJs("1");
	await sleep(1200);
	await waitFor("document.readyState === 'complete' && !!window.zcaMotion && document.querySelectorAll('#acct-list .acct').length > 0", 15000);
	await sleep(3200); // first-load stagger settles (6 rows, slowed to 15 %)

	// 1. row expand (grid-rows 260 ms → ~1.7 s wall time at 15 %)
	await evalJs(`document.querySelector('[data-acct="main"] .row').click()`);
	await sleep(450);
	await snap(path.join(OUT, "frame-01-row-expand.png"));
	await sleep(2200);

	// 2. tab slide + panels cross-fade
	await evalJs(`document.getElementById('tab-btn-add').click()`);
	await sleep(170);
	await snap(path.join(OUT, "frame-02-tab-slide.png"));
	await sleep(2400);
	await evalJs(`document.getElementById('tab-btn-accounts').click()`);
	await sleep(2300);

	// 3. number change + bar fill (manual refresh burns ~1 % of every balance)
	await evalJs(`document.getElementById('refresh').click()`);
	await waitFor(`!document.getElementById('refresh').disabled`, 10_000);
	await snap(path.join(OUT, "frame-03-number-change.png"));
	await sleep(380);
	await snap(path.join(OUT, "frame-04-bars.png"));
	await sleep(2300);

	// 4. connect: spinner → check morph → toast
	await evalJs(`document.getElementById('tab-btn-connect').click()`);
	await sleep(2300);
	await evalJs(`document.querySelector('#connect-list [data-acct="acct-demo-low"] [data-act="connect"]').click()`);
	await sleep(260);
	await snap(path.join(OUT, "frame-05-spinner.png"));
	await waitFor(`document.querySelector('#connect-list [data-acct="acct-demo-low"] [data-act="connect"]')?.dataset.mState === 'done'`, 6000);
	await sleep(700); // the check draws over ~1.3 s at 15 % — catch it mid-stroke
	await snap(path.join(OUT, "frame-06-check-morph.png"));
	await waitFor(`!!document.querySelector('.zca-toast')`, 8000);
	await sleep(60);
	await snap(path.join(OUT, "frame-07-toast.png"));
	await sleep(3500); // toast + status update settle

	// 5. remove dissolve (blur + fade + measured collapse)
	await evalJs(`document.getElementById('tab-btn-accounts').click()`);
	await sleep(2300);
	await evalJs(`document.querySelector('[data-acct="acct-demo-dup"] .row').click()`);
	await sleep(2200); // expansion settles
	await evalJs(`(() => {
		// Dup is the LAST row: scroll it near the top so the collapse (which
		// shrinks the document and drags the scroll up) keeps the row in view.
		const r = document.querySelector('[data-acct="acct-demo-dup"]');
		window.scrollTo(0, r.getBoundingClientRect().top + window.scrollY - 200);
	})()`);
	await sleep(300);
	// The dissolve's JS backstop (~410 ms) removes the row long before a
	// 15 %-slowed animation would finish — so freeze the toast + dissolve
	// animations mid-flight instead: a deterministic, truly mid-transition frame.
	const started = [];
	cdp.on("Animation.animationStarted", (p) => started.push(p.animation?.id));
	await evalJs(`document.querySelector('[data-acct="acct-demo-dup"] [data-act="remove"]').click()`);
	await sleep(120);
	await evalJs(`document.querySelector('[data-acct="acct-demo-dup"] [data-act="remove"]').click()`);
	await sleep(140); // toast-open + dissolve animations are running now
	// Rewind both to 100 ms and let the 15 % rate crawl from there: the capture
	// round trip adds ~40 ms of animation time, so the frame lands mid-dissolve.
	// (Animation.setPaused is rejected by Edge for these ids, so seek only.)
	const running = started.slice(-2);
	try { await cdp.send("Animation.seekAnimations", { animations: running, currentTime: 100 }); }
	catch {}
	await snap(path.join(OUT, "frame-08-remove-dissolve.png"));
	await sleep(1500);
	console.log("frames done →", OUT);
} catch (e) {
	console.error("frames-motion crashed:", e.message);
	process.exitCode = 1;
} finally {
	try { ws?.close(); } catch {}
	try { process.platform === "win32" ? spawn("taskkill", ["/pid", String(browser.pid), "/T", "/F"], { stdio: "ignore" }) : browser.kill("SIGKILL"); } catch {}
	server.kill();
	await sleepNode(300);
	process.exit(process.exitCode || 0);
}
