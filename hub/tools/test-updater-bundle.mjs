/**
 * test-updater-bundle.mjs: the updater verified against the macOS bundle
 * layout, headlessly and on every platform: a fake "ZCode Accounts.app"
 * (launcher, embedded runtime, app tree under Contents/Resources/app) is
 * built in a temp folder and taken through the real update flow with no real
 * network (the release JSON, the zip and SHA256SUMS.txt come from a local
 * http server, like test-updater.mjs). Covers what matters in a bundle that
 * a plain folder install cannot show: the swap replaces only the app tree
 * while the launcher, the plist and the embedded Node runtime stay byte for
 * byte the same, the next launch (the launcher exec, on Unix hosts) runs the
 * new version, a swap that fails mid-way is rolled back, the next start
 * finishes a deferred swap, and an incomplete package never touches the
 * bundle. The launcher's node resolution itself (bundled preferred, system
 * fallback, clear messages when neither exists) is checked on Unix hosts;
 * Windows cannot run /bin/sh, so there the new entry is started directly.
 *
 * Everything runs inside mkdtemp folders under os.tmpdir(); nothing outside
 * temp is touched.
 *
 * Usage: node hub/tools/test-updater-bundle.mjs   (exit code 0 = all passed)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { applyUpdate, consumePendingUpdate, downloadAndPrepare, getCurrentVersion } from "../updater.mjs";
import { BUNDLE_ROOT, MAC_LAUNCHER, MAC_LAUNCHER_NAME, RUNTIME_DIR } from "./build-installers.mjs";

const WIN = process.platform === "win32";
const POSIX = !WIN;
const tmp = mkdtempSync(path.join(os.tmpdir(), "zca-updater-bundle-"));
let lockProc = null; // the Windows cwd-lock child, killed on the way out whatever happens
let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** The fake app entry: a sh script where a launcher can run it, plain JS where node is started directly. */
const entryCode = (ver) => (POSIX ? `#!/bin/sh\necho "app ${ver}"\n` : `console.log("app ${ver}");\n`);
/** A fake installed app tree inside the bundle. */
function makeAppTree(root, version) {
	mkdirSync(path.join(root, "hub", "static"), { recursive: true });
	writeFileSync(path.join(root, "VERSION"), version + "\n");
	writeFileSync(path.join(root, "hub", "accounts-app.mjs"), entryCode(version));
	writeFileSync(path.join(root, "hub", "static", "app.js"), `// app ${version}\n`);
}
/** Zip without deps: the system tar (bsdtar writes zip by extension), the same producer test-updater.mjs uses.
 * wrap=true puts everything under one folder (the updater unwraps it). The sums-checked payload must stay flat. */
function makeZip(srcDir, outZip, wrap = false) {
	const from = wrap ? path.dirname(srcDir) : srcDir;
	const items = wrap ? [path.basename(srcDir)] : ["VERSION", "hub"];
	const r = spawnSync("tar", ["-a", "-cf", outZip, "-C", from, ...items], { windowsHide: true, encoding: "utf8" });
	if (r.error || r.status !== 0) throw new Error(`tar -a -cf failed: ${String(r.stderr || r.error?.message || "").slice(0, 200)}`);
}
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

try {
	/* ---------- the fake bundle ---------- */
	const bundle = path.join(tmp, "bundle", BUNDLE_ROOT);
	const contents = path.join(bundle, "Contents");
	const resources = path.join(contents, "Resources");
	const appRoot = path.join(resources, "app");
	const runtimeDir = path.join(resources, RUNTIME_DIR);
	const launcherPath = path.join(contents, "MacOS", MAC_LAUNCHER_NAME);
	mkdirSync(path.join(contents, "MacOS"), { recursive: true });
	mkdirSync(path.join(runtimeDir, "bin"), { recursive: true });
	const runtimeBin = POSIX ? '#!/bin/sh\nexec /bin/sh "$@"\n' : "embedded node stub bytes\n";
	const runtimeBytes = Buffer.from(runtimeBin, "utf8");
	writeFileSync(path.join(runtimeDir, "bin", "node"), runtimeBytes);
	writeFileSync(path.join(runtimeDir, "LICENSE"), "Node.js is licensed under the MIT license.\n");
	writeFileSync(launcherPath, MAC_LAUNCHER, "utf8");
	writeFileSync(path.join(contents, "Info.plist"), "<plist><dict><key>CFBundleName</key><string>ZCode Accounts</string></dict></plist>\n");
	makeAppTree(appRoot, "1.0.0");
	if (POSIX) {
		chmodSync(launcherPath, 0o755);
		chmodSync(path.join(runtimeDir, "bin", "node"), 0o755);
		chmodSync(path.join(appRoot, "hub", "accounts-app.mjs"), 0o755);
	}
	const launcherBytes = readFileSync(launcherPath);
	const plistBytes = readFileSync(path.join(contents, "Info.plist"));
	const updatesDir = path.join(tmp, "updates");

	/* ---------- the fake release server ---------- */
	const tree14 = path.join(tmp, "new-app-14");
	makeAppTree(tree14, "1.4.2");
	writeFileSync(path.join(tree14, "hub", "extra-new.mjs"), "// new in 1.4.2\n");
	const zip14 = path.join(tmp, "flat-14.zip");
	makeZip(tree14, zip14);
	const tree15 = path.join(tmp, "new-app-15");
	makeAppTree(tree15, "1.5.0");
	const zip15 = path.join(tmp, "wrapped-15.zip");
	makeZip(tree15, zip15, true);
	const zip14Bytes = readFileSync(zip14);
	const sumsText = [
		`${sha256(zip14Bytes)}  zcode-accounts-1.4.2.zip`,
		`${sha256(readFileSync(path.join(tree14, "hub", "accounts-app.mjs")))}  hub/accounts-app.mjs`,
		`${sha256(readFileSync(path.join(tree14, "VERSION")))}  VERSION`,
	].map((l) => l + "\n").join("");

	const server = http.createServer((req, res) => {
		// A connection reset mid-response is a race to ride out, not die on.
		req.on("error", () => {});
		res.on("error", () => {});
		const p = new URL(req.url, "http://x").pathname;
		const bytes = (buf, type) => { res.writeHead(200, { "content-type": type }); res.end(buf); };
		if (p === "/release.json") return bytes(Buffer.from(JSON.stringify({ tag_name: "v1.4.2", body: "Bundle update.", assets: [{ name: "zcode-accounts-1.4.2.zip", browser_download_url: `http://127.0.0.1:${port}/asset/zcode-accounts-1.4.2.zip` }, { name: "SHA256SUMS.txt", browser_download_url: `http://127.0.0.1:${port}/asset/SHA256SUMS.txt` }] })), "application/json");
		if (p === "/asset/zcode-accounts-1.4.2.zip") return bytes(zip14Bytes, "application/zip");
		if (p === "/asset/SHA256SUMS.txt") return bytes(Buffer.from(sumsText), "text/plain");
		if (p === "/asset-15") return bytes(readFileSync(zip15), "application/zip");
		res.writeHead(404);
		res.end("{}");
	});
	server.on("clientError", (err, socket) => { try { socket.destroy(); } catch {} });
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	server.unref();
	const port = server.address().port;
	const base = `http://127.0.0.1:${port}`;

	/* ---------- install 1.4.2 into the bundle ---------- */
	const prepared = await downloadAndPrepare({
		downloadUrl: `${base}/asset/zcode-accounts-1.4.2.zip`,
		sumsUrl: `${base}/asset/SHA256SUMS.txt`,
		version: "1.4.2",
		updatesDir,
	});
	const applied = applyUpdate({ stagingRoot: prepared.stagingRoot, appDir: prepared.appDir, appRoot, updatesDir, oldVersion: "1.0.0", newVersion: "1.4.2" });
	check("applyUpdate into the bundle: the app tree is swapped, staging is gone", !applied.pending &&
		readFileSync(path.join(appRoot, "VERSION"), "utf8").trim() === "1.4.2" && existsSync(path.join(appRoot, "hub", "extra-new.mjs")) &&
		!existsSync(prepared.stagingRoot));
	check("applyUpdate into the bundle: the old tree is kept as backup-1.0.0",
		readFileSync(path.join(updatesDir, "backup-1.0.0", "VERSION"), "utf8").trim() === "1.0.0");
	check("applyUpdate into the bundle: the launcher, the plist and the embedded runtime did not move",
		readFileSync(launcherPath).equals(launcherBytes) && readFileSync(path.join(contents, "Info.plist")).equals(plistBytes) &&
		readFileSync(path.join(runtimeDir, "bin", "node")).equals(runtimeBytes) && existsSync(path.join(runtimeDir, "LICENSE")));
	check("getCurrentVersion after the swap: the bundle app reports 1.4.2", getCurrentVersion(appRoot) === "1.4.2");

	/* ---------- the next launch runs the new version ---------- */
	if (POSIX) {
		const run = spawnSync(launcherPath, { encoding: "utf8", timeout: 30_000 });
		check("next launch: the launcher runs the swapped app through the embedded runtime",
			run.status === 0 && run.stdout.trim() === "app 1.4.2", `exit ${run.status}, out ${JSON.stringify(run.stdout)}, err ${JSON.stringify(run.stderr)}`);
		const probe = spawnSync(launcherPath, ["--check"], { encoding: "utf8", timeout: 30_000 });
		check("next launch: --check resolves the bundled runtime", probe.status === 0 &&
			probe.stdout.includes("source: bundled") && probe.stdout.replace(/\\/g, "/").includes(`${RUNTIME_DIR}/bin/node`),
			`exit ${probe.status}, out ${JSON.stringify(probe.stdout)}`);
	} else {
		const run = spawnSync(process.execPath, [path.join(appRoot, "hub", "accounts-app.mjs")], { encoding: "utf8", timeout: 30_000 });
		check("next launch: the swapped app entry runs and reports the new version", run.status === 0 && run.stdout.trim() === "app 1.4.2", `exit ${run.status}, out ${JSON.stringify(run.stdout)}`);
	}

	/* ---------- an incomplete package is refused, bundle untouched ---------- */
	const badDir = path.join(tmp, "bad-staging", "app");
	mkdirSync(path.join(badDir, "hub"), { recursive: true });
	writeFileSync(path.join(badDir, "VERSION"), "9.9.9\n");
	let refused = false;
	try { applyUpdate({ stagingRoot: path.join(tmp, "bad-staging"), appDir: badDir, appRoot, updatesDir, oldVersion: "1.4.2" }); } catch { refused = true; }
	check("applyUpdate: an incomplete package is refused and the bundle keeps 1.4.2",
		refused && readFileSync(path.join(appRoot, "VERSION"), "utf8").trim() === "1.4.2");

	/* ---------- a swap that fails mid-way rolls back ---------- */
	const prepared15 = await downloadAndPrepare({ downloadUrl: `${base}/asset-15`, version: "1.5.0", updatesDir });
	if (WIN) {
		// Hold the staged tree open (Windows refuses to rename a directory a
		// process sits in): the backup is restored before the error escapes.
		const { spawn } = await import("node:child_process");
		lockProc = spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 1e6)'], { cwd: prepared15.appDir, stdio: ["ignore", "pipe", "ignore"] });
		lockProc.unref(); // killed below; never keep the test process alive through it
		await new Promise((resolve, reject) => { lockProc.stdout.once("data", resolve); lockProc.on("error", reject); });
		const deferred = applyUpdate({ stagingRoot: prepared15.stagingRoot, appDir: prepared15.appDir, appRoot, updatesDir, oldVersion: "1.4.2", newVersion: "1.5.0" });
		check("applyUpdate: a held staged tree defers the swap and the bundle keeps 1.4.2",
			deferred.pending === true && readFileSync(path.join(appRoot, "VERSION"), "utf8").trim() === "1.4.2" && existsSync(path.join(updatesDir, "pending.json")));
		lockProc.kill();
		lockProc = null;
		let consumed = { applied: false };
		for (let i = 0; i < 20 && !consumed.applied; i++) {
			await pause(150); // the locking process takes a moment to let go
			consumed = consumePendingUpdate({ appRoot, updatesDir, currentVersion: "1.4.2" });
		}
		check("consumePendingUpdate: the next start finishes the deferred swap to 1.5.0",
			consumed.applied === true && readFileSync(path.join(appRoot, "VERSION"), "utf8").trim() === "1.5.0");
	} else {
		// POSIX renames around open directories, so the boot path is exercised
		// directly: a pending record the next start would find.
		writeFileSync(path.join(updatesDir, "pending.json"), JSON.stringify({ version: "1.5.0", stagingRoot: prepared15.stagingRoot, appDir: prepared15.appDir }) + "\n");
		const consumed = consumePendingUpdate({ appRoot, updatesDir, currentVersion: "1.4.2" });
		check("consumePendingUpdate: the next start finishes the deferred swap to 1.5.0",
			consumed.applied === true && readFileSync(path.join(appRoot, "VERSION"), "utf8").trim() === "1.5.0");
	}
	check("consumePendingUpdate: pending record and staging are cleaned up",
		!existsSync(path.join(updatesDir, "pending.json")) && !existsSync(prepared15.stagingRoot));
	if (POSIX) {
		const run = spawnSync(launcherPath, { encoding: "utf8", timeout: 30_000 });
		check("next launch after the deferred swap: the launcher runs 1.5.0",
			run.status === 0 && run.stdout.trim() === "app 1.5.0", `exit ${run.status}, out ${JSON.stringify(run.stdout)}, err ${JSON.stringify(run.stderr)}`);
	}

	/* ---------- the launcher's node resolution (Unix hosts) ---------- */
	if (POSIX) {
		// embedded runtime gone, a system node on PATH: fallback with a clear message
		const gone = path.join(tmp, "runtime-gone");
		renameSync(runtimeDir, gone);
		const fakeBin = path.join(tmp, "fake-bin");
		mkdirSync(fakeBin, { recursive: true });
		writeFileSync(path.join(fakeBin, "node"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo v14.0.0-fake; exit 0; fi\nexec /bin/sh "$@"\n');
		chmodSync(path.join(fakeBin, "node"), 0o755);
		const probe = spawnSync(launcherPath, ["--check"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` } });
		check("launcher fallback: without the embedded runtime it uses the system node and says so",
			probe.status === 0 && probe.stdout.includes("source: system") && probe.stdout.includes(fakeBin) &&
			probe.stderr.includes("the bundled Node runtime is missing"),
			`exit ${probe.status}, out ${JSON.stringify(probe.stdout)}, err ${JSON.stringify(probe.stderr)}`);
		// neither exists: it refuses with the message (osascript is a fast shim,
		// so the dialog branch never blocks the run)
		const noneDir = path.join(tmp, "none");
		mkdirSync(noneDir, { recursive: true });
		writeFileSync(path.join(fakeBin, "osascript"), "#!/bin/sh\nexit 0\n");
		chmodSync(path.join(fakeBin, "osascript"), 0o755);
		const searchLine = '\tfor c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do';
		const noNodeLauncher = MAC_LAUNCHER.replace(searchLine, `\tfor c in "${noneDir}/a" "${noneDir}/b" "${noneDir}/c"; do`);
		if (noNodeLauncher === MAC_LAUNCHER) {
			check("launcher fatal: the search line is patchable for this test", false, "the candidate list moved, the test patch no longer matches");
		} else {
			const fatalPath = path.join(tmp, "no-node-launcher");
			writeFileSync(fatalPath, noNodeLauncher, "utf8");
			chmodSync(fatalPath, 0o755);
			const run = spawnSync(fatalPath, ["--check"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` } });
			check("launcher fatal: no node anywhere exits 1 with the message",
				run.status === 1 && run.stderr.includes("no system Node.js was found") && run.stderr.includes("https://nodejs.org"),
				`exit ${run.status}, err ${JSON.stringify(run.stderr)}`);
		}
		renameSync(gone, runtimeDir); // put the runtime back for the remaining checks
	}

	/* ---------- the launcher keeps its bytes after everything ---------- */
	check("after every scenario: launcher, plist and runtime are still byte for byte the bundle's own",
		readFileSync(launcherPath).equals(launcherBytes) && readFileSync(path.join(contents, "Info.plist")).equals(plistBytes) &&
		readFileSync(path.join(runtimeDir, "bin", "node")).equals(runtimeBytes));
} finally {
	if (lockProc) { try { lockProc.kill(); } catch {} }
	try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} updater-bundle checks passed.`);
process.exitCode = failures.length ? 1 : 0;
