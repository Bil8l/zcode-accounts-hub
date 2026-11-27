/**
 * screenshot.mjs — renders the app in DEMO mode (made-up accounts, nothing
 * real touched) and saves a PNG of every tab in dark and light theme.
 *
 * Usage: node hub/screenshot.mjs [outDir] [--port 47400] [--height 820] [--expand] [--login]
 *   outDir defaults to hub/.screens (git-ignored).
 *   --expand  also saves accounts-expanded-<theme>.png with every row open.
 *   --login   also saves add-signin-<theme>.png with a sign-in in progress.
 * Output: <outDir>/<tab>-<theme>.png for tab in accounts|add|connect.
 * Every shot gets a fresh demo server (and port), so no shot sees another
 * shot's sign-in or button state. Requires Microsoft Edge (installed here).
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => {
	const i = args.indexOf(n);
	return i >= 0 ? args[i + 1] : d;
};
const outDir = path.resolve(args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? path.join(HERE, ".screens"));
const port = Number(opt("--port", 47400 + Math.floor(Math.random() * 500)));
const height = Number(opt("--height", 820));
const edge = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);
if (!edge) throw new Error("Microsoft Edge not found");
mkdirSync(outDir, { recursive: true });

let lastPort = port;
async function startServer() {
	lastPort += 1 + Math.floor(Math.random() * 20); // fresh port per shot: never race a socket in TIME_WAIT
	const server = spawn(process.execPath, [path.join(HERE, "accounts-app.mjs"), "--no-open"], {
		env: { ...process.env, ZCA_DEMO: "1", ZCA_PORT: String(lastPort) },
		stdio: ["ignore", "pipe", "inherit"],
	});
	await new Promise((resolve, reject) => {
		server.stdout.on("data", (d) => String(d).includes("ZCode Accounts on") && resolve());
		server.on("exit", (c) => reject(new Error("server exited " + c)));
		setTimeout(() => reject(new Error("server did not start")), 10_000);
	});
	return server;
}

// Expanded rows need a taller window than the real 820 px one to fit in one PNG.
const expandHeight = Math.max(height * 4, 3400);
// `&static` is the motion toolkit's static-capture guard: every helper renders
// its final state instantly, so no shot can catch an element mid-animation.
const shots = [
	{ name: "accounts", hash: "#accounts&static", height },
	{ name: "add", hash: "#add&static", height },
	{ name: "connect", hash: "#connect&static", height },
];
if (args.includes("--expand")) {
	shots.push({ name: "accounts-expanded", hash: "#accounts&expand=all&static", height: expandHeight });
	// One account in detail: its forecast line under each balance and the 7-day chart range.
	shots.push({ name: "account-detail", hash: "#accounts&expand=acct-demo-low&range=week&static", height: Math.max(height * 2, 1100) });
}
if (args.includes("--login")) shots.push({ name: "add-signin", hash: "#add&login=1&static", height });

const profile = path.join(outDir, ".edge-profile");
for (const theme of ["dark", "light"]) {
	for (const shot of shots) {
		const file = path.join(outDir, `${shot.name}-${theme}.png`);
		const server = await startServer();
		try {
			execFileSync(edge, [
				"--headless=new", "--disable-gpu", "--hide-scrollbars",
				`--window-size=480,${shot.height}`, "--virtual-time-budget=8000",
				`--blink-settings=preferredColorScheme=${theme === "dark" ? 0 : 1}`,
				`--user-data-dir=${profile}`, `--screenshot=${file}`,
				`http://127.0.0.1:${lastPort}/${shot.hash}`,
			], { stdio: "ignore" });
		} finally {
			server.kill();
		}
		console.log("saved", file);
	}
}
