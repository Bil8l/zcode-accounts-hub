"use strict";
/**
 * sea-setup.cjs: the entry script baked into the Windows setup exe that
 * hub/tools/build-installers.mjs builds. It runs as a Node single executable
 * application (SEA): the release zip rides along as an embedded asset, so
 * double-clicking the setup exe needs no Node on the machine.
 *
 * With no arguments it installs the app into the user's Programs area
 * (%LOCALAPPDATA%\Programs\ZCodeAccounts, per-user, no admin), installs the
 * bridge when a Node is present, writes the Desktop and Start menu shortcuts
 * and starts the app. Re-running it replaces the app tree: the running app is
 * stopped first, the old tree is renamed aside and only deleted once the new
 * one is in place, and a half-written install from an interrupted run is
 * recovered. Accounts and settings in ~\.zcode-accounts live outside it and
 * are never touched.
 *
 * Flags for scripts and tests:
 *   --version         print the setup version and exit
 *   --help            this text
 *   --dir <path>      install into <path> instead of the default location
 *   --no-shortcuts    skip the Desktop and Start menu shortcuts
 *   --no-launch       do not start the app afterwards
 *   --no-bridge       skip the bridge install and the patch scripts
 *
 * Note: an unknown flag refuses to run (exit 2) instead of guessing, so a
 * scripted install can never silently do the wrong thing. This file is
 * CommonJS because a SEA main script is CommonJS; the zip reader here is the
 * one from hub/tools/build-installers.mjs, kept in sync with it.
 */
const { spawn, spawnSync } = require("node:child_process");
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const sea = require("node:sea");

const VERSION_ASSET = "version.txt";
const ZIP_ASSET = "app.zip";
const EXTRA_PREFIX = "extra/";
const INSTALL_NAME = "ZCodeAccounts";
const USAGE = [
	"ZCode Accounts setup",
	"",
	"With no arguments: installs the app (per-user, no admin), adds the Desktop",
	"and Start menu shortcuts and starts it. Re-running it updates the app;",
	"accounts and settings in ~\\.zcode-accounts are kept.",
	"",
	"Flags:",
	"  --version         print the setup version and exit",
	"  --help            show this text",
	"  --dir <path>      install into <path> instead of the default location",
	"  --no-shortcuts    skip the Desktop and Start menu shortcuts",
	"  --no-launch       do not start the app afterwards",
	"  --no-bridge       skip the bridge install and the patch scripts",
].join("\n");

/** An embedded SEA asset as a Buffer (getAsset hands out an ArrayBuffer). */
function readAsset(key) {
	try {
		return Buffer.from(sea.getAsset(key));
	} catch (e) {
		if (String(e.code) === "ERR_NOT_IN_SEA") throw new Error("this script must run inside the setup exe built by hub/tools/build-installers.mjs");
		throw e;
	}
}

/* ---------- zip: same central-directory reader as build-installers.mjs ---------- */

function zipReadEntries(buf) {
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
	}
	if (eocd < 0) throw new Error("the embedded app package is not a zip archive");
	const count = buf.readUInt16LE(eocd + 10);
	let off = buf.readUInt32LE(eocd + 16);
	const out = [];
	for (let n = 0; n < count; n++) {
		if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("the embedded app package is corrupt");
		const method = buf.readUInt16LE(off + 10);
		const compSize = buf.readUInt32LE(off + 20);
		const nameLen = buf.readUInt16LE(off + 28);
		const extraLen = buf.readUInt16LE(off + 30);
		const commentLen = buf.readUInt16LE(off + 32);
		const localOff = buf.readUInt32LE(off + 42);
		const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
		if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`the embedded app package is corrupt at ${name}`);
		const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
		const raw = buf.subarray(dataStart, dataStart + compSize);
		let data;
		if (method === 0) data = Buffer.from(raw);
		else if (method === 8) data = zlib.inflateRawSync(raw);
		else throw new Error(`the embedded app package uses an unsupported method for ${name}`);
		out.push({ name, dir: name.endsWith("/"), data });
		off += 46 + nameLen + extraLen + commentLen;
	}
	return out;
}

function extractZipEntries(entries, destDir) {
	for (const e of entries) {
		const parts = e.name.split("/");
		if (parts.includes("..")) throw new Error(`the embedded app package tries to escape its folder: ${e.name}`);
		const target = path.join(destDir, ...parts);
		if (e.dir) {
			mkdirSync(target, { recursive: true });
			continue;
		}
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, e.data);
	}
}

/** Move a directory, across drives too (rename first; copy + remove when the OS can't). */
function moveDir(src, dest) {
	mkdirSync(path.dirname(dest), { recursive: true });
	try {
		renameSync(src, dest);
	} catch (e) {
		if (e.code !== "EXDEV") throw e;
		cpSync(src, dest, { recursive: true });
		rmSync(src, { recursive: true, force: true });
	}
}

/* ---------- the steps ---------- */

function parseFlags(argv) {
	const flags = { dir: null, noShortcuts: false, noLaunch: false, noBridge: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--dir") {
			const v = argv[++i];
			if (!v || v.startsWith("--")) return fail(`--dir needs a path\n\n${USAGE}`, 2);
			flags.dir = v;
		} else if (a === "--no-shortcuts") flags.noShortcuts = true;
		else if (a === "--no-launch") flags.noLaunch = true;
		else if (a === "--no-bridge") flags.noBridge = true;
		else return fail(`unknown flag "${a}"\n\n${USAGE}`, 2);
	}
	return flags;
}

function fail(message, code = 1) {
	process.stderr.write(message + "\n");
	process.exitCode = code;
	return null;
}

/** Where a real node lives, for the bridge and the patch scripts (the setup
 * exe itself runs without one, so PATH is the first place to look). */
function findNode() {
	const where = spawnSync("where.exe", ["node"], { windowsHide: true, encoding: "utf8" });
	if (where.status === 0) {
		const first = String(where.stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
		if (first && existsSync(first)) return first;
	}
	for (const c of [path.join(process.env.ProgramFiles ?? "", "nodejs", "node.exe"), path.join(process.env.LOCALAPPDATA ?? "", "Programs", "nodejs", "node.exe")]) {
		if (c && existsSync(c)) return c;
	}
	return null;
}

function defaultInstallDir() {
	const local = process.env.LOCALAPPDATA;
	if (!local) throw new Error("LOCALAPPDATA is not set; pass --dir <path> to choose the install folder");
	return path.join(local, "Programs", INSTALL_NAME);
}

/**
 * Stop the processes holding the install tree open: the app server (node),
 * its .vbs launcher (wscript), its Edge window (msedge) and the tray helper
 * (powershell running tray.ps1); anything whose own executable lives inside
 * the tree counts too. Replacing a live install used to leave a half-written
 * one behind (an emptied hub next to the old root files, which then also
 * looked like a foreign directory): the tree is only replaced after every
 * holder is gone, and a refusal happens before anything is deleted.
 */
function stopTreeHolders(target) {
	const found = spawnSync("powershell.exe", [
		"-NoProfile", "-NonInteractive", "-Command",
		"$t = $env:ZCA_SETUP_TARGET; if ($t) { $t = $t.ToLower() } else { exit 0 }; " +
		"Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($t) } | " +
		"ForEach-Object { \"$($_.ProcessId)`t$($_.Name)\" }",
	], { windowsHide: true, encoding: "utf8", timeout: 30_000, env: { ...process.env, ZCA_SETUP_TARGET: path.resolve(target) } });
	if (found.status !== 0 || !found.stdout) return [];
	const allow = new Set(["node.exe", "wscript.exe", "msedge.exe"]);
	const pids = [];
	for (const line of String(found.stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
		const tab = line.indexOf("\t");
		if (tab <= 0) continue;
		const pid = Number(line.slice(0, tab));
		const name = line.slice(tab + 1).toLowerCase();
		if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
		if (allow.has(name) || (name === "powershell.exe" && line.toLowerCase().includes("tray.ps1"))) pids.push(pid);
	}
	for (const pid of pids) {
		spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 30_000 });
	}
	return pids;
}

function install(flags) {
	const version = readAsset(VERSION_ASSET).toString("utf8").trim();
	const target = path.resolve(flags.dir ?? defaultInstallDir());
	if (path.parse(target).root === path.parse(target).dir) throw new Error(`refusing to use a drive root as the install folder: ${target}`);
	console.log(`ZCode Accounts setup ${version}`);
	console.log(`Installing into ${target}`);

	// Unpack the embedded release zip into a staging folder first, then swap
	// it into place, so a failed unpack never leaves a half-written install.
	const tmp = mkdtempSync(path.join(os.tmpdir(), "zca-setup-"));
	const staged = path.join(tmp, "staged");
	try {
		const entries = zipReadEntries(readAsset(ZIP_ASSET));
		if (!entries.some((e) => e.name === "hub/accounts-app.mjs")) throw new Error("the embedded app package is not a complete app package");
		extractZipEntries(entries, staged);
		// The patch scripts ride as extra assets (export-ignore keeps them out
		// of the zip): the app asks users to re-run them after bridge updates.
		for (const name of ["patch-zcode-acp-server.mjs", "patch-t3-nightly.mjs", "set-model-context-window.mjs", "run-finalize.vbs"]) {
			try {
				writeFileSync(path.join(staged, name), readAsset(EXTRA_PREFIX + name));
			} catch { /* an extra the build did not embed: fine */ }
		}
		if (existsSync(target)) {
			const listing = readdirSync(target);
			const ours = existsSync(path.join(target, "VERSION")) || existsSync(path.join(target, "hub"));
			if (!ours && listing.length) {
				throw new Error(`${target} exists and is not a ZCodeAccounts install; clear it first (or pass --dir <path> with an empty folder)`);
			}
			const holders = stopTreeHolders(target);
			if (holders.length) console.log(`Stopped the running ZCode Accounts (process ${holders.join(", process ")}).`);
		}
		// Replace by renaming the old tree aside first and deleting it only
		// after the new one is in place: any failure leaves either the whole
		// old install or the whole new one, never a half-written mix.
		const backup = path.join(path.dirname(target), `${INSTALL_NAME}-old-${Date.now()}`);
		let movedOld = false;
		if (existsSync(target)) {
			try {
				moveDir(target, backup);
				movedOld = true;
			} catch {
				throw new Error(`${target} is still held open by a running program; close ZCode Accounts (the tray too) and run this setup again`);
			}
		}
		try {
			moveDir(staged, target);
		} catch (e) {
			if (movedOld) moveDir(backup, target); // the old install goes back, nothing is lost
			throw e;
		}
		if (movedOld) {
			try {
				rmSync(backup, { recursive: true, force: true });
			} catch {
				console.log(`NOTE: the previous install's leftover folder could not be removed: ${backup}`);
			}
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	console.log("App files in place (accounts and settings in ~\\.zcode-accounts are untouched).");

	// Bridge + patches, best effort: without a Node the app still installs and
	// shows what is missing when it starts.
	if (flags.noBridge) {
		console.log("Skipping the bridge install (--no-bridge).");
	} else {
		const node = findNode();
		if (!node) {
			console.log("Node.js was not found; skipping the bridge install. The app will show what is missing;");
			console.log("then install Node.js from https://nodejs.org and run this setup again.");
		} else {
			const npmCli = path.join(path.dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
			const bridgeOk = existsSync(path.join(process.env.APPDATA ?? "", "npm", "node_modules", "zcode-acp-server", "dist", "index.js"));
			if (bridgeOk) {
				console.log("The bridge (zcode-acp-server) is already installed.");
			} else if (!existsSync(npmCli)) {
				console.log("npm was not found next to Node; the bridge did not install.");
				console.log("Then run this in a terminal: npm install -g zcode-acp-server");
			} else {
				console.log("Installing the bridge (zcode-acp-server), this can take a minute...");
				const r = spawnSync(node, [npmCli, "install", "-g", "zcode-acp-server"], { windowsHide: true, stdio: "inherit", timeout: 300_000 });
				if (r.status !== 0) {
					console.log("WARNING: the bridge did not install. The app will show what is missing;");
					console.log("then run this in a terminal: npm install -g zcode-acp-server");
				}
			}
			const patch = path.join(target, "patch-zcode-acp-server.mjs");
			if (existsSync(patch)) {
				try {
					spawnSync(node, [patch], { cwd: target, windowsHide: true, stdio: "ignore", timeout: 120_000 });
				} catch { /* patches are best effort; they abort by themselves when the anchor moved */ }
			}
		}
	}

	// Shortcuts point at the app's own launcher script (repo icon included).
	if (flags.noShortcuts) {
		console.log("Skipping the shortcuts (--no-shortcuts).");
	} else {
		const ps1 = path.join(target, "hub", "install-shortcuts.ps1");
		if (!existsSync(ps1)) {
			console.log("NOTE: install-shortcuts.ps1 is missing from the package; no shortcuts were created.");
		} else {
			const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1], { windowsHide: true, timeout: 60_000 });
			if (r.status !== 0) console.log("WARNING: the shortcuts were not created (install-shortcuts.ps1 exited " + r.status + ").");
		}
	}

	// Start the app through its .vbs launcher (no console window).
	if (flags.noLaunch) {
		console.log("Not starting the app (--no-launch).");
	} else {
		const vbs = path.join(target, "hub", "ZCode Accounts.vbs");
		const wscript = path.join(process.env.WINDIR ?? "C:\\Windows", "System32", "wscript.exe");
		if (!existsSync(vbs) || !existsSync(wscript)) {
			console.log("NOTE: the app launcher was not found; start the app from the shortcuts or install-shortcuts.ps1.");
		} else {
			const child = spawn(wscript, [vbs], { detached: true, stdio: "ignore" });
			child.on("error", () => {});
			child.unref();
			console.log("Started the app.");
		}
	}
	console.log(`Done. Installed at ${target}.`);
}

function main() {
	// The flag changed name across Node versions (isSingleExecutable, isSea);
	// undefined means "unknown", the asset read below gives the clear error.
	const isSea = sea.isSea ?? sea.isSingleExecutable;
	if (isSea === false) {
		console.log("sea-setup.cjs is the entry script for the Windows setup exe; build it with hub/tools/build-installers.mjs.");
		process.exitCode = 1;
		return;
	}
	const argv = process.argv.slice(2);
	if (argv.includes("--help")) {
		console.log(USAGE);
		return;
	}
	if (argv.includes("--version")) {
		console.log(`ZCode Accounts setup ${readAsset(VERSION_ASSET).toString("utf8").trim()}`);
		return;
	}
	const flags = parseFlags(argv);
	if (!flags) return;
	install(flags);
	if (argv.length === 0 && process.stdout.isTTY) {
		// Double-clicked from Explorer: keep the window readable, then close.
		console.log("");
		console.log("Press Enter to close this window.");
		process.stdin.resume();
		process.stdin.once("data", () => process.exit(0));
		process.stdin.once("end", () => process.exit(0));
	}
}

try {
	main();
} catch (e) {
	process.stderr.write(`The install failed: ${e.message}\n`);
	process.exitCode = 1;
}
