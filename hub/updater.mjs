/**
 * updater.mjs: in-app self-update from GitHub Releases: one click in the app
 * window, no browser, Windows and macOS alike.
 *
 * Flow: checkUpdate() asks the GitHub API for the latest release and compares
 * it with the repo-root VERSION file; downloadAndPrepare() streams the release
 * zip into ~/.zcode-accounts/updates/staging-<ver>/, verifies it against
 * SHA256SUMS.txt (zip hash before extraction, per-file hashes after, release
 * artifacts in the sums skipped), and
 * unpacks it with the system tar; applyUpdate() swaps the staged tree for the
 * running app directory (backup at updates/backup-<oldver>, restored on any
 * failure); restartApp() relaunches node hub/accounts-app.mjs detached and
 * exits this process. User data lives in ~/.zcode-accounts, outside the app
 * directory, so an update never touches it.
 *
 * Release contract (must match the release CI exactly): releases are tagged
 * v<semver> and carry an asset named zcode-accounts-<semver>.zip (no leading
 * "v"), plus an optional SHA256SUMS.txt in sha256sum format ("<hash>  <name>").
 * The sums file covers the release artifacts (the zip and the platform
 * installers beside it), so the per-file pass inside the extracted zip skips
 * entries that name other release assets: the zip's own hash already
 * guarantees everything inside it.
 *
 * Windows note: a live swap can fail while another program holds the app
 * directory open (a terminal cd'd into it, a running sign-in child). In that
 * case nothing is lost: staging is kept and recorded in updates/pending.json,
 * and the next start finishes the swap before anything else runs
 * (consumePendingUpdate). The tray helper and the Edge window profile would
 * otherwise be the usual holders, and the app releases them before swapping.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GITHUB_API = "https://api.github.com/repos/Bil8l/zcode-accounts-hub/releases/latest";
const UA = "zcode-accounts-hub-updater";
const HUB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.dirname(HUB_DIR); // the repo root: hub/ lives inside it
export const DATA_DIR = path.join(os.homedir(), ".zcode-accounts");
export const UPDATES_DIR = path.join(DATA_DIR, "updates");
const API_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/* ---------- versions ---------- */

/** The running app's version: the repo-root VERSION file, "0.0.0-dev" without one. */
export function getCurrentVersion(rootDir = APP_ROOT) {
	try {
		const v = readFileSync(path.join(rootDir, "VERSION"), "utf8").trim();
		if (SEMVER_RE.test(v)) return v.replace(/^v/i, "");
	} catch {}
	return "0.0.0-dev";
}

/** Semver triple of "1.2.3" / "v1.2.3" / "1.2.3-beta.1", or null when it isn't one. */
export function parseVersion(v) {
	const m = String(v ?? "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
	if (!m) return null;
	return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : null };
}

/**
 * -1 / 0 / 1 for "is a older/before b" (semver rules: numeric fields, a
 * prerelease sorts before its release, numeric prerelease identifiers before
 * alphanumeric ones). Unparseable versions sort before parseable ones.
 */
export function compareVersions(a, b) {
	const x = parseVersion(a), y = parseVersion(b);
	if (!x && !y) return 0;
	if (!x) return -1;
	if (!y) return 1;
	for (const k of ["major", "minor", "patch"]) {
		if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
	}
	if (!x.pre && !y.pre) return 0;
	if (!x.pre) return 1;
	if (!y.pre) return -1;
	for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
		const xi = x.pre[i], yi = y.pre[i];
		if (xi === undefined) return -1;
		if (yi === undefined) return 1;
		const num = /^\d+$/;
		if (num.test(xi) && num.test(yi)) {
			const d = Number(xi) - Number(yi);
			if (d) return d < 0 ? -1 : 1;
		} else if (num.test(xi) !== num.test(yi)) return num.test(xi) ? -1 : 1;
		else if (xi !== yi) return xi < yi ? -1 : 1;
	}
	return 0;
}

/**
 * The update payload of a /releases/latest answer: the asset named
 * zcode-accounts-<version>.zip (release contract), plus SHA256SUMS.txt when
 * the release carries one, plus every asset name (the sums file covers the
 * release's other artifacts, which the package check must skip). Null for
 * drafts, prereleases or a missing asset: the app must never install
 * something it can't verify.
 */
export function findRelease(release) {
	if (!release || release.draft || release.prerelease) return null;
	const version = String(release.tag_name ?? "").replace(/^v/i, "");
	if (!parseVersion(version)) return null;
	const assets = Array.isArray(release.assets) ? release.assets : [];
	const asset = assets.find((a) => a?.name === `zcode-accounts-${version}.zip`);
	if (!asset?.browser_download_url) return null;
	const sums = assets.find((a) => a?.name === "SHA256SUMS.txt") ?? null;
	const assetNames = assets.map((a) => String(a?.name ?? "")).filter(Boolean);
	return { version, tagName: String(release.tag_name), asset, sums, assetNames, notes: String(release.body ?? "").trim() };
}

/* ---------- http (stdlib only, redirects followed, no deps) ---------- */

/** https everywhere, except plain http on loopback (what the tests run their fake release server on). */
function httpFor(url) {
	const u = new URL(url);
	if (u.protocol === "https:") return https;
	if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")) return http;
	throw new Error("Update sources must use https");
}

// agent: false: one fresh connection per request. The updater makes only a few
// calls per operation, and a reused idle socket can be reset under it
// (ECONNRESET), which CI caught as a crash and a real update would too.
function get(url, { timeoutMs = API_TIMEOUT_MS, headers = {}, redirects = 0 } = {}) {
	return new Promise((resolve, reject) => {
		if (redirects > 5) return reject(new Error("Too many redirects"));
		let req;
		try {
			req = httpFor(url).get(url, { agent: false, headers: { "User-Agent": UA, ...headers } }, (res) => {
				onResponse(res);
			});
		} catch (e) {
			return reject(e);
		}
		function onResponse(res) {
			if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
				res.resume(); // drain, so the socket can be reused for the redirect
				get(new URL(res.headers.location, url), { timeoutMs, headers, redirects: redirects + 1 }).then(resolve, reject);
				return;
			}
			resolve(res);
		}
		req.setTimeout(timeoutMs, () => req.destroy(new Error("Request timed out")));
		req.on("error", reject);
	});
}

async function getJson(url, opts) {
	const res = await get(url, { ...opts, headers: { Accept: "application/vnd.github+json", ...opts?.headers } });
	if (res.statusCode !== 200) {
		res.resume();
		throw new Error(`Update check failed (HTTP ${res.statusCode})`);
	}
	const chunks = [];
	for await (const chunk of res) chunks.push(chunk);
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new Error("The update check got an answer that wasn't JSON");
	}
}

async function downloadTo(url, file, opts = {}) {
	const res = await get(url, opts);
	if (res.statusCode !== 200) {
		res.resume();
		throw new Error(`The update download failed (HTTP ${res.statusCode})`);
	}
	await new Promise((resolve, reject) => {
		const out = createWriteStream(file);
		res.on("error", reject);
		out.on("error", reject);
		out.on("finish", resolve);
		res.pipe(out);
	});
}

/* ---------- checksums ---------- */

/** Lowercase sha256 of a file's contents. */
export function sha256File(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** A sha256sum file as name → hash; "hash  name" and "hash *name" both understood. */
export function parseSums(text) {
	const out = new Map();
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)/);
		if (m) out.set(m[2].trim().replace(/\\/g, "/"), m[1].toLowerCase());
	}
	return out;
}

/**
 * Check a download against SHA256SUMS.txt. Without `dir`: the zip's own hash
 * (the "before extraction" check). With `dir`: every checksummed file inside
 * the extracted tree (the "after extraction" check); a listed file that is
 * missing is a mismatch, and an entry pointing outside the package is refused.
 * Entries naming other release artifacts (`skipNames`, e.g. the platform
 * installers the sums covers alongside the zip) are skipped: they live beside
 * the zip, never inside it, and the zip's own hash already guarantees the
 * whole package.
 */
export function verifySums({ sumsText, zipName, zipPath, dir, skipNames = [] } = {}) {
	const sums = parseSums(sumsText);
	if (zipPath) {
		const expected = sums.get(zipName);
		if (expected && expected !== sha256File(zipPath)) throw new Error("The downloaded update doesn't match its checksum, so it was not installed");
	}
	if (dir) {
		const root = path.resolve(dir);
		for (const [name, hash] of sums) {
			if (name === zipName || name === "SHA256SUMS.txt" || skipNames.includes(name)) continue;
			const file = path.resolve(root, ...name.split("/"));
			if (file !== root && !file.startsWith(root + path.sep)) throw new Error("A checksum entry points outside the package, update refused");
			if (!existsSync(file) || statSync(file).isDirectory()) throw new Error(`A checksummed file is missing from the package: ${name}`);
			if (sha256File(file) !== hash) throw new Error(`A packaged file doesn't match its checksum: ${name}, update refused`);
		}
	}
	return sums;
}

/* ---------- unpack & move ---------- */

/**
 * Unpack a zip with the system tar (the bsdtar that ships with Windows 10 and
 * macOS reads zip). Windows fallback: PowerShell's Expand-Archive, for installs
 * where tar is missing.
 */
export function extractZip(zipPath, destDir) {
	mkdirSync(destDir, { recursive: true });
	const run = (cmd, args) => spawnSync(cmd, args, { windowsHide: true, timeout: 120_000 });
	let r = run("tar", ["-xf", zipPath, "-C", destDir]);
	if ((r.error || r.status !== 0) && process.platform === "win32") {
		const q = (p) => "'" + String(p).replace(/'/g, "''") + "'";
		r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(destDir)} -Force`]);
	}
	if (r.error) throw new Error(`Couldn't unpack the update: ${r.error.message}`);
	if (r.status !== 0) throw new Error(`Couldn't unpack the update (exit ${r.status}): ${String(r.stderr || r.stdout || "").trim().slice(0, 300)}`);
}

/** Move a directory, across drives too (rename first; copy + remove when the OS can't). */
export function moveDir(src, dest) {
	mkdirSync(path.dirname(dest), { recursive: true });
	try {
		renameSync(src, dest);
	} catch (e) {
		if (e.code !== "EXDEV") throw e;
		cpSync(src, dest, { recursive: true });
		rmSync(src, { recursive: true, force: true });
	}
}

/**
 * The safe swap: the current app directory becomes backupDir, the staged tree
 * takes its place, a .git folder is carried over into the fresh tree, staging
 * is deleted. This process steps out of the app directory first (Windows won't
 * rename a process's own cwd). A failure that leaves the app directory missing
 * is rolled back before the error is rethrown; nothing else throws past here
 * without the original tree back in place.
 */
function swapTree({ appRoot, updatesDir, staged, backupDir, stagingRoot }) {
	const gitDir = path.join(appRoot, ".git");
	const gitHeld = path.join(updatesDir, ".git-held");
	const keepGit = existsSync(gitDir);
	const wasCwd = process.cwd();
	try {
		mkdirSync(updatesDir, { recursive: true });
		if (keepGit) {
			rmSync(gitHeld, { recursive: true, force: true });
			moveDir(gitDir, gitHeld);
		}
		try { process.chdir(updatesDir); } catch {}
		let backupMoved = false;
		try {
			moveDir(appRoot, backupDir);
			backupMoved = true;
			moveDir(staged, appRoot);
		} catch (e) {
			if (backupMoved && !existsSync(appRoot)) {
				try { rmSync(appRoot, { recursive: true, force: true }); } catch {}
				moveDir(backupDir, appRoot);
			}
			throw e;
		}
		if (keepGit) moveDir(gitHeld, path.join(appRoot, ".git"));
		if (stagingRoot) rmSync(stagingRoot, { recursive: true, force: true });
		try { process.chdir(wasCwd); } catch {}
		return { backupDir };
	} catch (e) {
		if (keepGit && !existsSync(gitDir) && existsSync(gitHeld)) {
			try { moveDir(gitHeld, gitDir); } catch {}
		}
		try { process.chdir(wasCwd); } catch {}
		throw e;
	}
}

const pendingPath = (updatesDir) => path.join(updatesDir ?? UPDATES_DIR, "pending.json");

function readPending(updatesDir) {
	try {
		const p = JSON.parse(readFileSync(pendingPath(updatesDir), "utf8"));
		if (p && typeof p.stagingRoot === "string" && typeof p.appDir === "string") return p;
	} catch {}
	return null;
}

/* ---------- the steps behind the endpoints ---------- */

/**
 * Move the staged tree into place. Returns { pending: true } when the swap had
 * to be deferred because something held the app directory open: staging stays
 * put, the deferral is recorded in updates/pending.json, and the next start
 * finishes the swap on its own (consumePendingUpdate). User data lives outside
 * the app directory, so nothing of the user's is ever at risk here.
 */
export function applyUpdate({ stagingRoot, appDir, appRoot = APP_ROOT, updatesDir = UPDATES_DIR, oldVersion, newVersion } = {}) {
	if (!stagingRoot || !appDir) throw new Error("No staged update was given");
	if (!existsSync(appDir)) throw new Error("The staged update is gone. Check for updates and install again");
	if (!existsSync(path.join(appDir, "hub", "accounts-app.mjs"))) throw new Error("The staged update isn't a complete app package");
	const version = oldVersion ?? getCurrentVersion(appRoot);
	const backupDir = path.join(updatesDir, `backup-${version}`);
	rmSync(backupDir, { recursive: true, force: true }); // a leftover backup of the same version is stale
	try {
		return swapTree({ appRoot, updatesDir, staged: appDir, backupDir, stagingRoot });
	} catch (e) {
		mkdirSync(updatesDir, { recursive: true });
		writeFileSync(
			pendingPath(updatesDir),
			JSON.stringify({ version: newVersion ?? null, stagingRoot, appDir, error: String(e?.message ?? e), at: Date.now() }, null, 2) + "\n",
		);
		return { pending: true, error: String(e?.message ?? e) };
	}
}

/**
 * Called once at the very start of the app, before the tray or any child
 * could hold the app directory open: finishes a swap deferred by applyUpdate
 * (updates/pending.json). A record that has gone stale (already installed, or
 * its staging vanished) is removed; a swap that fails again keeps the record
 * for the next start and reports why.
 */
export function consumePendingUpdate({ appRoot = APP_ROOT, updatesDir = UPDATES_DIR, currentVersion } = {}) {
	const pending = readPending(updatesDir);
	if (!pending) return { applied: false };
	const clear = () => { try { rmSync(pendingPath(updatesDir), { force: true }); } catch {} };
	const current = currentVersion ?? getCurrentVersion(appRoot);
	if (pending.version && compareVersions(pending.version, current) <= 0) {
		clear(); // the staged version is already what's running: nothing to do
		return { applied: false, stale: true };
	}
	if (!existsSync(pending.appDir)) {
		clear();
		return { applied: false, stale: true };
	}
	try {
		const backupDir = path.join(updatesDir, `backup-${current}`);
		rmSync(backupDir, { recursive: true, force: true });
		swapTree({ appRoot, updatesDir, staged: pending.appDir, backupDir, stagingRoot: pending.stagingRoot });
		clear();
		return { applied: true, version: pending.version, backupDir };
	} catch (e) {
		return { applied: false, version: pending.version, error: String(e?.message ?? e) };
	}
}

/**
 * Download the release zip (and SHA256SUMS.txt when the release carries one)
 * into updates/staging-<ver>/, verify the zip's hash, unpack it and verify
 * every checksummed file inside (entries naming other release artifacts are
 * skipped: they live beside the zip, see verifySums). Returns
 * { stagingRoot, appDir, version }; anything that fails removes the staging
 * directory on its way out.
 */
export async function downloadAndPrepare({ downloadUrl, sumsUrl = null, version, zipName, skipNames = [], updatesDir = UPDATES_DIR, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
	if (!downloadUrl || !version) throw new Error("Nothing to download. Check for updates first");
	const stagingRoot = path.join(updatesDir, `staging-${version}`);
	try {
		rmSync(stagingRoot, { recursive: true, force: true });
		mkdirSync(stagingRoot, { recursive: true });
		const name = zipName ?? `zcode-accounts-${version}.zip`;
		const zipPath = path.join(stagingRoot, name);
		await downloadTo(downloadUrl, zipPath, { timeoutMs });
		let sumsText = null;
		if (sumsUrl) {
			await downloadTo(sumsUrl, path.join(stagingRoot, "SHA256SUMS.txt"), { timeoutMs });
			sumsText = readFileSync(path.join(stagingRoot, "SHA256SUMS.txt"), "utf8");
			verifySums({ sumsText, zipName: name, zipPath }); // before extraction: the zip itself
		}
		const extractDir = path.join(stagingRoot, "app");
		extractZip(zipPath, extractDir);
		if (sumsText) verifySums({ sumsText, zipName: name, dir: extractDir, skipNames }); // after extraction: the files inside
		// A zip that wraps everything in one folder is common; unwrap it so the
		// staged tree is the app tree itself.
		const entries = readdirSync(extractDir, { withFileTypes: true });
		const dirs = entries.filter((d) => d.isDirectory());
		const appDir = dirs.length === 1 && entries.length === 1 ? path.join(extractDir, dirs[0].name) : extractDir;
		// A .git inside the package would clash with this install's own (swapTree carries that one over).
		rmSync(path.join(appDir, ".git"), { recursive: true, force: true });
		if (!existsSync(path.join(appDir, "hub", "accounts-app.mjs"))) throw new Error("The unpacked update isn't a complete app package");
		return { stagingRoot, appDir, version };
	} catch (e) {
		rmSync(stagingRoot, { recursive: true, force: true }); // never leave half-verified staging behind
		throw e;
	}
}

/* ---------- status the server reports ---------- */

const status = {
	state: "idle", // idle · checking · up-to-date · available · downloading · installing · ready-restart · error
	currentVersion: null,
	latestVersion: null,
	tagName: null,
	assetName: null,
	notes: null,
	downloadUrl: null,
	sumsUrl: null,
	assetNames: null,
	checkedAt: null,
	error: null,
	busy: false, // a check or an install is running right now
};

/** The GET /api/update/status answer. */
export function updateStatus() {
	const pending = readPending(UPDATES_DIR);
	return {
		...status,
		currentVersion: status.currentVersion ?? getCurrentVersion(),
		pending: !!pending,
		pendingError: pending?.error ?? null,
	};
}

/**
 * Ask GitHub for the latest release and compare it with the running version.
 * Never throws: a failure is recorded as an error state the UI can retry.
 */
export async function checkUpdate(opts = {}) {
	if (status.busy) return { ...updateStatus(), error: "An update check or install is already running" };
	status.busy = true;
	status.state = "checking";
	status.error = null;
	const current = opts.currentVersion ?? getCurrentVersion(opts.rootDir);
	status.currentVersion = current;
	try {
		const release = await getJson(opts.apiUrl ?? GITHUB_API, { timeoutMs: opts.timeoutMs ?? API_TIMEOUT_MS });
		const found = findRelease(release);
		if (!found) throw new Error("The latest release has no installable package for this app");
		status.latestVersion = found.version;
		status.tagName = found.tagName;
		status.assetName = found.asset.name;
		status.downloadUrl = found.asset.browser_download_url;
		status.sumsUrl = found.sums?.browser_download_url ?? null;
		status.assetNames = found.assetNames;
		status.notes = found.notes;
		status.checkedAt = Date.now();
		status.state = compareVersions(found.version, current) > 0 ? "available" : "up-to-date";
	} catch (e) {
		status.state = "error";
		status.error = String(e?.message ?? e);
	}
	status.busy = false;
	return updateStatus();
}

/**
 * The one-click install behind POST /api/update/apply: download, verify, swap.
 * Returns the status at once (state "downloading") and keeps moving the status
 * along while it works; the UI polls /api/update/status. Never throws.
 */
export function installUpdate(opts = {}) {
	if (status.busy) return { ...updateStatus(), error: "An update install is already running" };
	if (status.state !== "available" || !status.downloadUrl) return { ...updateStatus(), error: "No update is ready. Check for updates first" };
	status.busy = true;
	status.state = "downloading";
	status.error = null;
	runInstall({ downloadUrl: status.downloadUrl, sumsUrl: status.sumsUrl, version: status.latestVersion, skipNames: status.assetNames ?? [], ...opts }).catch(() => {});
	return updateStatus();
}

async function runInstall(opts) {
	try {
		const prepared = await downloadAndPrepare(opts);
		status.state = "installing";
		const result = applyUpdate({
			stagingRoot: prepared.stagingRoot,
			appDir: prepared.appDir,
			oldVersion: status.currentVersion ?? undefined,
			newVersion: prepared.version,
			...opts,
		});
		status.state = "ready-restart";
		status.latestVersion = prepared.version;
		if (result.pending) {
			status.pending = true; // the restart finishes the deferred swap (consumePendingUpdate)
			status.error = result.error ?? null;
		}
	} catch (e) {
		status.state = "error";
		status.error = String(e?.message ?? e);
	} finally {
		status.busy = false;
	}
}

/**
 * Relaunch node hub/accounts-app.mjs detached (same env and arguments, cwd at
 * the app root) and exit this process. The listening socket is closed first so
 * the new copy can take the port; `graceMs` lets the last response reach the
 * page. Works when the app was started from a terminal too: the child is in
 * its own process group with its own stdio, so it outlives this process.
 */
export function restartApp({ server, graceMs = 300, rootDir = APP_ROOT, args = process.argv.slice(2) } = {}) {
	const start = () => {
		const child = spawn(process.execPath, [path.join(rootDir, "hub", "accounts-app.mjs"), ...args], {
			cwd: rootDir,
			// ZCA_UPDATER_RESTART: the restarted copy retries the port a few times,
			// because this process may still be letting go of it when the child binds.
			env: { ...process.env, ZCA_UPDATER_RESTART: "1" },
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		});
		child.on("error", () => {}); // if the relaunch can't start, this copy simply stays up
		child.unref();
		setTimeout(() => process.exit(0), 100).unref();
	};
	if (server) {
		try { server.closeAllConnections?.(); } catch {}
		let done = false;
		const once = () => { if (!done) { done = true; start(); } };
		server.close(once);
		setTimeout(once, 700).unref(); // don't wait forever on a stuck connection
	} else {
		setTimeout(start, graceMs).unref();
	}
	return true;
}
