/**
 * test-macos-bundle.mjs: the full macOS artifact exercised the way a user
 * meets it, gated behind ZCA_MACOS_BUNDLE_FULL=1 because it builds the
 * bundles (which downloads the pinned Node runtimes from nodejs.org) and, on
 * a Mac, launches the darwin binaries. The CI workflow runs it in a dedicated
 * macos-latest job; everywhere else the fast suites cover the same logic.
 *
 * What it does:
 *   1. builds the artifacts (or takes an existing out dir via --dist <dir>),
 *   2. checks both bundle zips structurally (launcher, plist, embedded
 *      runtime, app tree, modes),
 *   3. on a Mac: extracts the host-arch bundle with the system tools and
 *      asserts the executable bits survived on disk, launches the embedded
 *      node binary (--version), checks the launcher's node resolution
 *      (bundled, then system fallback, then the refusal with a clear
 *      message), and runs the updater against a copy of the bundle: a fake
 *      release (local http server, no real network) is downloaded, verified
 *      and swapped in, and the launcher then runs the new version inside the
 *      bundle.
 *
 * Everything runs inside mkdtemp folders under os.tmpdir(); nothing outside
 * temp is touched, no real app is installed or modified.
 *
 * Usage: ZCA_MACOS_BUNDLE_FULL=1 node hub/tools/test-macos-bundle.mjs [--dist <dir>]
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyUpdate, downloadAndPrepare } from "../updater.mjs";
import {
	BUNDLE_ROOT, EMBEDDED_NODE_VERSION, MAC_LAUNCHER, MAC_LAUNCHER_NAME, RUNTIME_DIR,
	artifactNames, readVersion, zipReadEntries,
} from "./build-installers.mjs";

const MAC = process.platform === "darwin";
const POSIX = process.platform !== "win32";
const here = path.dirname(fileURLToPath(import.meta.url));

if (process.env.ZCA_MACOS_BUNDLE_FULL !== "1") {
	console.log("skipped (set ZCA_MACOS_BUNDLE_FULL=1 to build and exercise the real bundles; the CI workflow runs it on macos-latest)");
	process.exit(0);
}

let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { windowsHide: true, encoding: "utf8", timeout: 300_000, ...opts });

/* ---------- the artifacts: build or take --dist ---------- */
const args = process.argv.slice(2);
let dist = null;
let ownDist = null; // a dist this test built itself (cleaned up at the end)
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--dist") dist = path.resolve(args[++i]);
	else {
		console.error(`unknown argument "${args[i]}" (usage: --dist <out dir>)`);
		process.exit(2);
	}
}
const version = readVersion(path.join(here, "..", ".."));
const names = artifactNames(version);
if (!dist) {
	dist = mkdtempSync(path.join(os.tmpdir(), "zca-macos-bundle-dist-"));
	ownDist = dist;
	console.log(`building the artifacts into ${dist}`);
	const r = run(process.execPath, [path.join(here, "build-installers.mjs"), "--out", dist]);
	console.log(String(r.stdout ?? "").trim());
	if (r.status !== 0) {
		console.error(String(r.stderr ?? ""));
		console.error("the build failed");
		process.exit(1);
	}
}
const bundlePaths = { arm64: path.join(dist, names.macArm64), x64: path.join(dist, names.macX64) };
if (!existsSync(bundlePaths.arm64) || !existsSync(bundlePaths.x64)) {
	console.error(`no bundles in ${dist}: build first with node hub/tools/build-installers.mjs --out ${dist}`);
	process.exit(1);
}

/* ---------- structure of both bundles ---------- */
for (const [arch, bundlePath] of Object.entries(bundlePaths)) {
	const entries = zipReadEntries(readFileSync(bundlePath));
	const find = (n) => entries.find((e) => e.name === n);
	const launcher = find(`${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`);
	const plist = find(`${BUNDLE_ROOT}/Contents/Info.plist`);
	const node = find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/bin/node`);
	const license = find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/LICENSE`);
	const versionTxt = find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/version.txt`);
	const appEntry = find(`${BUNDLE_ROOT}/Contents/Resources/app/hub/accounts-app.mjs`);
	check(`${arch}: launcher, plist, runtime, license and app tree present with their modes`,
		launcher?.mode === 0o755 && launcher.data.subarray(0, 9).toString("utf8") === "#!/bin/sh" &&
		!!plist && !!node && node.mode === 0o755 && node.data.length > 10_000_000 &&
		!!license && !!appEntry, JSON.stringify({ launcher: launcher?.mode, node: node?.mode, nodeSize: node?.data.length }));
	check(`${arch}: runtime version note names the pinned runtime`, versionTxt?.data.toString("utf8").includes(`node v${EMBEDDED_NODE_VERSION}`) === true);
	check(`${arch}: launcher prefers the embedded runtime`, launcher.data.toString("utf8").includes("$RESOURCES/runtime/bin/node"));
}

/* ---------- on a Mac: extraction, launch, launcher resolution, updater ---------- */
let extractDir = null;
let installDir = null;
if (MAC) {
	const hostArch = process.arch === "arm64" ? "arm64" : "x64";
	const unpack = mkdtempSync(path.join(os.tmpdir(), "zca-macos-bundle-unpack-"));
	extractDir = unpack;
	const zipPath = bundlePaths[hostArch];
	console.log(`extracting the ${hostArch} bundle with the system tools`);
	let extracted = false;
	for (const [cmd, a] of [["tar", ["-xf", zipPath, "-C", unpack]], ["unzip", ["-q", zipPath, "-d", unpack]]]) {
		const r = run(cmd, a);
		if (r.status === 0) { extracted = true; break; }
	}
	check("extraction: a system tool unpacks the Finder zip", extracted);
	const app = path.join(unpack, BUNDLE_ROOT);
	const launcherFile = path.join(app, "Contents", "MacOS", MAC_LAUNCHER_NAME);
	const nodeBin = path.join(app, "Contents", "Resources", RUNTIME_DIR, "bin", "node");
	check("extraction: the launcher and the embedded node carry 0755 on disk",
		existsSync(launcherFile) && existsSync(nodeBin) &&
		(statSync(launcherFile).mode & 0o777) === 0o755 && (statSync(nodeBin).mode & 0o777) === 0o755);
	check("extraction: Info.plist and the app tree landed", existsSync(path.join(app, "Contents", "Info.plist")) &&
		existsSync(path.join(app, "Contents", "Resources", "app", "hub", "accounts-app.mjs")));

	// the embedded node binary itself
	const v = run(nodeBin, ["--version"]);
	check("launch: the embedded node binary runs and is the pinned version",
		v.status === 0 && v.stdout.trim() === `v${EMBEDDED_NODE_VERSION}`, `exit ${v.status}, out ${JSON.stringify(v.stdout)}, err ${JSON.stringify(v.stderr)}`);

	// launcher resolution: bundled
	const probe = run(launcherFile, ["--check"]);
	check("launcher: --check resolves the bundled runtime",
		probe.status === 0 && probe.stdout.includes("source: bundled") && probe.stdout.replace(/\\/g, "/").includes(`${RUNTIME_DIR}/bin/node`) &&
		probe.stdout.includes(`v${EMBEDDED_NODE_VERSION}`), `exit ${probe.status}, out ${JSON.stringify(probe.stdout)}, err ${JSON.stringify(probe.stderr)}`);

	// launcher resolution: system fallback with a clear message
	const gone = path.join(unpack, "runtime-gone");
	renameSync(path.join(app, "Contents", "Resources", RUNTIME_DIR), gone);
	const probeSys = run(launcherFile, ["--check"]);
	check("launcher: without the embedded runtime it falls back to a system node and says so",
		probeSys.status === 0 && probeSys.stdout.includes("source: system") && probeSys.stderr.includes("the bundled Node runtime is missing"),
		`exit ${probeSys.status}, out ${JSON.stringify(probeSys.stdout)}, err ${JSON.stringify(probeSys.stderr)}`);

	// launcher resolution: nothing anywhere, clear refusal (osascript is a fast
	// shim so the dialog branch never blocks the run)
	const fakeBin = path.join(unpack, "fake-bin");
	mkdirSync(fakeBin, { recursive: true });
	writeFileSync(path.join(fakeBin, "osascript"), "#!/bin/sh\nexit 0\n");
	chmodSync(path.join(fakeBin, "osascript"), 0o755);
	const noneDir = path.join(unpack, "none");
	mkdirSync(noneDir, { recursive: true });
	const searchLine = '\tfor c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do';
	const noNodeLauncher = MAC_LAUNCHER.replace(searchLine, `\tfor c in "${noneDir}/a" "${noneDir}/b" "${noneDir}/c"; do`);
	const fatalPath = path.join(unpack, "no-node-launcher");
	writeFileSync(fatalPath, noNodeLauncher, "utf8");
	chmodSync(fatalPath, 0o755);
	const probeNone = run(fatalPath, ["--check"], { env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` } });
	check("launcher: no node anywhere exits 1 with the message",
		probeNone.status === 1 && probeNone.stderr.includes("no system Node.js was found") && probeNone.stderr.includes("https://nodejs.org"),
		`exit ${probeNone.status}, err ${JSON.stringify(probeNone.stderr)}`);
	renameSync(gone, path.join(app, "Contents", "Resources", RUNTIME_DIR));

	/* ---------- the updater inside a copy of the real bundle ---------- */
	installDir = mkdtempSync(path.join(os.tmpdir(), "zca-macos-bundle-install-"));
	const copy = path.join(installDir, BUNDLE_ROOT);
	const cp = run("cp", ["-R", app, copy]);
	check("the bundle copy for the update test exists", cp.status === 0 && existsSync(path.join(copy, "Contents", "MacOS", MAC_LAUNCHER_NAME)));
	const appRoot = path.join(copy, "Contents", "Resources", "app");
	const updatesDir = path.join(installDir, "updates");

	// the payload: a complete app tree whose entry just reports its version
	const tree = path.join(installDir, "new-app");
	mkdirSync(path.join(tree, "hub"), { recursive: true });
	writeFileSync(path.join(tree, "VERSION"), "1.5.0\n");
	writeFileSync(path.join(tree, "hub", "accounts-app.mjs"), 'console.log("bundle app 1.5.0");\n');
	const payload = path.join(installDir, "payload.zip");
	const mk = run("tar", ["-a", "-cf", payload, "-C", tree, "VERSION", "hub"]);
	check("the update payload zip was built", mk.status === 0 && existsSync(payload), `exit ${mk.status}, ${String(mk.stderr).slice(0, 120)}`);

	const server = http.createServer((req, res) => {
		req.on("error", () => {});
		res.on("error", () => {});
		const bytes = (buf, type) => { res.writeHead(200, { "content-type": type }); res.end(buf); };
		if (req.url.endsWith(".zip")) return bytes(readFileSync(payload), "application/zip");
		res.writeHead(404);
		res.end("{}");
	});
	server.on("clientError", (err, socket) => { try { socket.destroy(); } catch {} });
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	server.unref();
	const port = server.address().port;

	const prepared = await downloadAndPrepare({
		downloadUrl: `http://127.0.0.1:${port}/zcode-accounts-1.5.0.zip`,
		version: "1.5.0",
		updatesDir,
	});
	const applied = applyUpdate({ stagingRoot: prepared.stagingRoot, appDir: prepared.appDir, appRoot, updatesDir, oldVersion: version, newVersion: "1.5.0" });
	check("updater inside the bundle: the swap replaced the app tree, the launcher and runtime stayed",
		!applied.pending && readFileSync(path.join(appRoot, "VERSION"), "utf8").trim() === "1.5.0" &&
		(statSync(path.join(copy, "Contents", "Resources", RUNTIME_DIR, "bin", "node")).mode & 0o777) === 0o755);

	// the next launch runs the new version, through the embedded runtime
	const after = run(path.join(copy, "Contents", "MacOS", MAC_LAUNCHER_NAME), [], { timeout: 60_000 });
	check("updater inside the bundle: the next launch runs the new version",
		after.status === 0 && after.stdout.trim() === "bundle app 1.5.0",
		`exit ${after.status}, out ${JSON.stringify(after.stdout)}, err ${JSON.stringify(after.stderr)}`);
} else {
	console.log("launch and updater checks skipped: they need real macOS (the CI workflow runs them on macos-latest)");
}

/* ---------- cleanup ---------- */
try { if (extractDir) rmSync(extractDir, { recursive: true, force: true }); } catch {}
try { if (installDir) rmSync(installDir, { recursive: true, force: true }); } catch {}
try { if (ownDist) rmSync(ownDist, { recursive: true, force: true }); } catch {}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} macos-bundle checks passed.`);
process.exitCode = failures.length ? 1 : 0;
