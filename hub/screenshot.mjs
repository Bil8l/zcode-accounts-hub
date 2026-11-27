/**
 * screenshot.mjs — renders the app in DEMO mode (made-up accounts, nothing
 * real touched) and saves a PNG of every tab in dark and light theme.
 *
 * Usage: node hub/screenshot.mjs [outDir] [--port 47400] [--height 1300]
 *   outDir defaults to hub/.screens (git-ignored).
 * Output: <outDir>/<tab>-<theme>.png for tab in accounts|add|connect.
 * Requires Microsoft Edge (installed on this machine).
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
const height = Number(opt("--height", 1300));
const edge = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);
if (!edge) throw new Error("Microsoft Edge not found");
mkdirSync(outDir, { recursive: true });

const server = spawn(process.execPath, [path.join(HERE, "accounts-app.mjs"), "--no-open"], {
	env: { ...process.env, ZCA_DEMO: "1", ZCA_PORT: String(port) },
	stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((resolve, reject) => {
	server.stdout.on("data", (d) => String(d).includes("ZCode Accounts on") && resolve());
	server.on("exit", (c) => reject(new Error("server exited " + c)));
	setTimeout(() => reject(new Error("server did not start")), 10_000);
});

const profile = path.join(outDir, ".edge-profile");
try {
	for (const theme of ["dark", "light"]) {
		for (const tab of ["accounts", "add", "connect"]) {
			const file = path.join(outDir, `${tab}-${theme}.png`);
			execFileSync(edge, [
				"--headless=new", "--disable-gpu", "--hide-scrollbars",
				`--window-size=480,${height}`, "--virtual-time-budget=8000",
				`--blink-settings=preferredColorScheme=${theme === "dark" ? 0 : 1}`,
				`--user-data-dir=${profile}`, `--screenshot=${file}`,
				`http://127.0.0.1:${port}/#${tab}`,
			], { stdio: "ignore" });
			console.log("saved", file);
		}
	}
} finally {
	server.kill();
}
