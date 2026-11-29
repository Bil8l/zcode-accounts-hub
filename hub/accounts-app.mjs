/**
 * accounts-app.mjs, the "ZCode Accounts" app: a small local window that lists every
 * signed-in ZCode account, shows each plan balance (left %, reset/expiry, a
 * usage line over time), signs in new accounts, and gives copy-ready values
 * for adding each account to T3 Code as its own provider.
 *
 * Run: node accounts-app.mjs            (opens the window)
 *      node accounts-app.mjs --no-open  (server only, for testing)
 *      node accounts-app.mjs --tray     (no window: the tray icon on Windows,
 *                                        a background server on macOS)
 *
 * Env:  ZCA_PORT=<n>   listen on another port (default 47321)
 *       ZCA_DEMO=1     made-up accounts from demo-data.mjs; every button is
 *                      simulated, no real sign-ins, files or T3 settings are
 *                      touched. Use this for design work and screenshots.
 *       ZCA_LABELS_FILE=<path>  where account nicknames are kept (default
 *                      ~/.zcode-accounts/labels.json, override only in tests).
 *
 * Static assets: files in ./static are served at /static/<name>.
 *
 * Accounts are discovered, not registered: the main ~/.zcode (only while it
 * holds a sign-in) plus every folder under ~/.zcode-accounts that holds a
 * signed-in .zcode tree. Removing signs the main tree out; other folders are
 * deleted. Usage history: ~/.zcode-accounts/usage-history.ndjson (one sample
 * per balance per refresh, every settings.refreshSec, window open or not).
 * The server binds 127.0.0.1 only and requires a per-run token on every API
 * call. With "keep running in the tray" (settings.mjs) it stays up after the
 * window closes (tray icon on Windows, background process on macOS); otherwise
 * it exits ~1 min after.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { demoState } from "./demo-data.mjs";
import { normalizeLabel, readLabel, readLabels, setLabel } from "./labels.mjs";
import { removeTreeNoFollow } from "./safe-remove.mjs";
import { autoStatus, connectAccount, connectAuto, disconnectAccount, disconnectAuto, t3Status } from "./t3-connect.mjs";
import { ACCOUNTS_ROOT, BRIDGE, HISTORY_DAYS, HISTORY_FILE, MAIN_TREE, probe, probeAccounts, readHistory, ZCODE_BIN } from "./accounts.mjs";
import { nodeCommand } from "./paths.mjs";
import { clean as cleanSettings, DEFAULTS, readSettings, writeSettings } from "./settings.mjs";
import { checkUpdate, consumePendingUpdate, installUpdate, restartApp, updateStatus } from "./updater.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.ZCA_PORT) || 47321;
const DEMO = process.env.ZCA_DEMO === "1";
const STATIC_DIR = path.join(HERE, "static");
const STATIC_TYPES = { ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json; charset=utf-8" };
const ACTIONS_LOG = path.join(ACCOUNTS_ROOT, "actions.log");
/** Audit trail of every change this app makes (who/what/when), one line each. */
function logAction(text) {
	try {
		appendFileSync(ACTIONS_LOG, `${new Date().toISOString()}  ${text}\n`);
	} catch {}
}
const KEYRING_HOOK = path.join(HERE, "..", "keyring-resolve.mjs");
const SETUP = path.join(HERE, "setup-account.mjs");
const IDLE_EXIT_MS = 90_000;
const MAC = process.platform === "darwin";
// --tray: started at sign-in (Start with Windows / Start at login): the tray
// icon on Windows, a windowless background server on macOS.
const TRAY_START = process.argv.includes("--tray");
const NO_OPEN = process.argv.includes("--no-open") || TRAY_START;
// ZCA_NO_BROWSER=1 (tests): the sign-in flow runs as usual, but no browser is
// actually launched.
const NO_BROWSER = process.env.ZCA_NO_BROWSER === "1";
let settings = DEMO ? { ...DEFAULTS } : readSettings();
const TOKEN = randomBytes(18).toString("hex");

mkdirSync(ACCOUNTS_ROOT, { recursive: true });

/** Newest synced provider table (the CLI needs it to sign in standalone). */
function builtinTable() {
	const root = path.join(MAIN_TREE, "v2", "runtime", "provider");
	let best = null;
	let bestRev = -1;
	try {
		for (const plat of readdirSync(root)) {
			for (const ver of readdirSync(path.join(root, plat))) {
				for (const ep of readdirSync(path.join(root, plat, ver))) {
					const f = path.join(root, plat, ver, ep, "zcode-builtin.json");
					if (!existsSync(f)) continue;
					try {
						const rev = JSON.parse(readFileSync(f, "utf8")).revision ?? -1;
						if (rev > bestRev) {
							bestRev = rev;
							best = { file: f, version: ver };
						}
					} catch {}
				}
			}
		}
	} catch {}
	return best;
}

/*
 * The server refreshes on its own every settings.refreshSec, window open or
 * not (with the tray on, the app keeps running after the window closes), so
 * the usage history and "last used" stay current. The page only reads the
 * cache and asks again at nextAt. A read during a refresh waits for it.
 */
let cache = null;
let inflight = null;
let refreshTimer = null;
const refreshMs = () => settings.refreshSec * 1000;
const nextAt = () => (cache ? cache.at + refreshMs() : Date.now());
function scheduleRefresh() {
	clearTimeout(refreshTimer);
	refreshTimer = setTimeout(() => readAccounts(true).catch(() => {}), Math.max(1000, nextAt() - Date.now()));
	refreshTimer.unref();
}
let forcedNext = null;
function readAccounts(force) {
	// A forced read needs data newer than the call (a sign-in just finished), so it runs after a refresh
	// already under way. Every forced caller meanwhile shares that one follow-up read.
	if (inflight && force) {
		const again = () => { forcedNext = null; return readAccounts(true); };
		return (forcedNext ??= inflight.then(again, again));
	}
	if (inflight) return inflight;
	if (!force && cache && Date.now() - cache.at < refreshMs()) return Promise.resolve(cache.data);
	inflight = probeAll().finally(() => {
		inflight = null;
		scheduleRefresh();
	});
	return inflight;
}
async function probeAll() {
	const data = await probeAccounts();
	const now = Date.now();
	try {
		const lines = data
			.filter((a) => a.ok)
			.flatMap((a) => a.balances.map((b) => JSON.stringify({ t: now, acct: a.key, id: b.id, rem: b.remaining, tot: b.total })))
			.join("\n");
		if (lines) appendFileSync(HISTORY_FILE, lines + "\n");
	} catch {}
	cache = { at: now, data };
	return data;
}

/**
 * Drop samples older than HISTORY_DAYS (run at start). The app now records
 * around the clock while it sits in the tray, so the file would otherwise grow
 * without end, and every read goes through all of it.
 */
function trimHistory() {
	try {
		const cutoff = Date.now() - HISTORY_DAYS * 86_400_000;
		const lines = readFileSync(HISTORY_FILE, "utf8").split("\n").filter(Boolean);
		const kept = lines.filter((l) => {
			try { return JSON.parse(l).t >= cutoff; } catch { return false; }
		});
		if (kept.length === lines.length) return;
		const tmp = HISTORY_FILE + ".tmp";
		writeFileSync(tmp, kept.join("\n") + (kept.length ? "\n" : ""));
		renameSync(tmp, HISTORY_FILE);
	} catch {}
}

/* ---------------- sign-in of a new account ---------------- */
let login = null; // { proc, folder, url, state, message, cli }
// The sign-in CLI needs ~2.5 s to print its link (1.1 s of that is loading its
// 15 MB bundle). The Add account tab starts one ahead of time ("standby"), so
// Start sign-in can open the page at once. A standby that isn't used within
// WARM_MAX_MS is stopped and its empty folder removed.
let standby = null;
const WARM_MAX_MS = 5 * 60_000;
// A sign-in that nobody finishes (the page closed, the wrong page used, the
// user walked away) holds its CLI and folder forever; the wait now ends by
// itself. ZCA_LOGIN_WAIT_MS overrides the wait, for the tests.
const LOGIN_WAIT_MS = Number(process.env.ZCA_LOGIN_WAIT_MS) || 15 * 60_000;

/** Start `zcode login zai` in a fresh acct-* folder; cli.url fills in once the CLI prints it. */
function spawnLoginCli() {
	const table = builtinTable();
	const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
	let folder = path.join(ACCOUNTS_ROOT, `acct-${stamp}`);
	for (let n = 2; existsSync(folder); n++) folder = path.join(ACCOUNTS_ROOT, `acct-${stamp}-${n}`);
	mkdirSync(folder, { recursive: true });
	const env = { ...process.env, ZCODE_DATA_BASE_DIR: folder, BROWSER: "none" };
	delete env.ZCODE_HOME;
	if (table) {
		env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = table.file;
		env.ZCODE_APP_VERSION = table.version;
	}
	// --no-browser: the CLI's own browser launch goes through the Windows shell,
	// which cuts the authorize URL at its first "&" (the user saw a "Field
	// required: response_type, redirect_uri, state" page). The app opens the full
	// URL itself instead (argument array, no shell).
	const proc = spawn(process.execPath, ["--import", "file:///" + KEYRING_HOOK.replace(/\\/g, "/"), ZCODE_BIN, "login", "zai", "--no-browser"], {
		env,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const cli = { proc, folder, url: null, output: "", startedAt: Date.now(), onUrl: null, adopted: false };
	// Without a listener a failed spawn (blocked exe) is an uncaught error that takes the server down; "exit" still follows.
	proc.on("error", (e) => (cli.output += `\nError: ${e.message}`));
	const onData = (chunk) => {
		cli.output += chunk.toString();
		const flat = cli.output.replace(/\r?\n(?=[^\s])/g, (m, off) => (/https?:\/\/\S*$/.test(cli.output.slice(0, off)) ? "" : m));
		const m = flat.match(/https:\/\/chat\.z\.ai\/api\/oauth\/authorize\?\S+/);
		if (m && !cli.url) {
			cli.url = m[0];
			cli.onUrl?.();
		}
	};
	proc.stdout.on("data", onData);
	proc.stderr.on("data", onData);
	proc.on("exit", () => {
		if (cli.adopted) return;
		if (standby === cli) standby = null;
		cleanupFolder(folder);
	});
	return cli;
}

function dropStandby() {
	const s = standby;
	standby = null;
	if (!s) return;
	try {
		s.proc.kill();
	} catch {}
}

/** Called when the Add account tab opens: have a sign-in link ready before the click. */
function warmLogin() {
	if (login?.state === "waiting") return;
	if (standby && Date.now() - standby.startedAt < WARM_MAX_MS && standby.proc.exitCode === null) return;
	dropStandby();
	standby = spawnLoginCli();
}

function startLogin() {
	if (login?.state === "waiting") return login;
	let cli = standby && Date.now() - standby.startedAt < WARM_MAX_MS && standby.proc.exitCode === null ? standby : null;
	const warmed = !!cli;
	if (!cli) dropStandby();
	standby = null;
	cli ??= spawnLoginCli();
	cli.adopted = true;
	const { proc, folder } = cli;
	const session = { proc, folder, cli, url: null, state: "waiting", message: "Starting sign-in…", timer: null };
	login = session;
	logAction(`sign-in     start (${warmed ? "warmed" : "fresh"})`);
	// A sign-in nobody finishes holds its CLI and folder forever; end the wait
	// on its own and say so in the window and the action log.
	session.timer = setTimeout(() => {
		if (session.state !== "waiting") return;
		session.state = "failed";
		session.message = `The sign-in didn't finish within ${Math.max(1, Math.round(LOGIN_WAIT_MS / 60_000))} min, so it was stopped. Start again and finish it in the page that opens.`;
		logAction(`sign-in     timeout (${path.basename(folder)} removed)`);
		try {
			proc.kill();
		} catch {}
		cleanupFolder(folder);
	}, LOGIN_WAIT_MS);
	const onUrl = () => {
		session.url = cli.url;
		logAction("sign-in     link");
		// Open it once; the buttons and Copy link stay as the fallback.
		try {
			openInBrowser("default");
		} catch {
			session.message = "Couldn't open a browser. Copy the link and sign in with the account you want to add.";
		}
	};
	if (cli.url) onUrl();
	else cli.onUrl = onUrl;
	proc.on("exit", async (code) => {
		clearTimeout(session.timer);
		if (session.state !== "waiting") return;
		if (code !== 0) {
			session.state = "failed";
			session.message = (cli.output.match(/Error:.*$/m)?.[0] ?? "Sign-in did not complete.").slice(0, 300);
			logAction(`sign-in     failed (exit ${code}) ${session.message.slice(0, 150)}`);
			cleanupFolder(folder);
			return;
		}
		session.message = "Signed in. Setting up the account…";
		logAction("sign-in     exit (code 0)");
		execFile(process.execPath, [SETUP, folder], { windowsHide: true }, async () => {
			try {
				const tree = path.join(folder, ".zcode");
				// A CLI that exits 0 without writing its login would have been
				// reported as "Added" with nothing to show for it.
				if (!existsSync(path.join(tree, "v2", "credentials.json"))) {
					session.state = "failed";
					session.message = "The sign-in ended without a login. Nothing was added. Start again and complete the page that opens.";
					logAction(`sign-in     failed (no credentials after exit 0)`);
					cleanupFolder(folder);
					return;
				}
				const res = await probe({ isMain: false, tree });
				const others = (await readAccounts(true)).filter((a) => a.tree !== tree);
				const dup = others.find((a) => a.user?.id && a.user.id === res.user?.id);
				if (dup) {
					cleanupFolder(folder);
					session.state = "duplicate";
					session.message = `That was ${res.user.name || res.user.email}, which is already listed. Nothing was added. Use a private window signed in to a different account.`;
				} else {
					session.state = "done";
					const who = `${res.user?.name || "account"}${res.user?.email ? ` (${res.user.email})` : ""}`;
					logAction(`sign-in     ${path.basename(folder)} (${who})`);
					cache = null;
					// Automatic connect (a setting, on by default): an account with a plan goes straight into T3 Code.
					if (res.ok && res.balances?.length && !settings.autoConnect) {
						session.message = `Added ${who}. Press Connect to T3 Code to add it there.`;
					} else if (res.ok && res.balances?.length) {
						try {
							const added = { key: path.basename(folder), user: res.user };
							await connect(added.key);
							session.message = `Added ${who} and connected it to T3 Code as "${providerName(added)}".`;
						} catch (e) {
							session.message = `Added ${who}, but it couldn't be connected to T3 Code (${String(e.message).replace(/\s*Try again\.?$/, "").replace(/\.$/, "")}). Press Connect to T3 Code to try again.`;
						}
					} else {
						session.message = `Added ${who}. It has no ZCode plan yet, so it wasn't connected to T3 Code.`;
					}
				}
				cache = null;
			} catch (e) {
				// Nothing past here may hang the panel on "Setting up the account…".
				session.state = "failed";
				session.message = `Signed in, but setting the account up failed: ${String(e?.message ?? e).slice(0, 200)}`;
				logAction(`sign-in     failed (setup) ${String(e?.message ?? e).slice(0, 150)}`);
			}
		});
	});
	return session;
}

function cleanupFolder(folder) {
	// Only ever removes a folder this app just created for a sign-in that
	// failed or duplicated an existing account.
	if (!folder.startsWith(ACCOUNTS_ROOT + path.sep) || !path.basename(folder).startsWith("acct-")) return;
	try {
		removeAccountFiles(folder);
	} catch {}
}

/** Delete the OS credential-store key of one sign-in (Credential Manager on Windows, Keychain on macOS; keyed by sha256 of its credentials.json path). */
function deleteCredentialKey(credentials) {
	try {
		// The sign-in is encrypted with a key stored under sha256(<credentials path>).
		const req = createRequire(path.join(path.dirname(BRIDGE), "..", "package.json"));
		const { Entry } = req("@napi-rs/keyring");
		new Entry("ZCode Credential Encryption", createHash("sha256").update(credentials).digest("hex")).deletePassword();
	} catch {
		/* no key stored (sign-in never finished) */
	}
}

/** Delete an account folder plus its credential-store key. Never follows the shared-folder links. */
function removeAccountFiles(folder) {
	const resolved = path.resolve(folder);
	if (path.dirname(resolved) !== path.resolve(ACCOUNTS_ROOT)) throw new Error("refusing to remove a folder outside .zcode-accounts");
	deleteCredentialKey(path.join(resolved, ".zcode", "v2", "credentials.json"));
	removeTreeNoFollow(resolved);
}

function connectInfo() {
	// nodeCommand(): "node" on Windows; an absolute path on macOS, where apps
	// started at login do not get the shell's PATH.
	return { executable: nodeCommand(), bridge: BRIDGE, zcodeBin: ZCODE_BIN };
}

/* ---------- ZCode · Auto (auto-bridge.mjs picks the account per chat) ---------- */
const AUTO_SCRIPT = path.join(HERE, "auto-bridge.mjs");
const AUTO_LOG = path.join(ACCOUNTS_ROOT, "auto-switch.log");
const AUTO_LOG_SHOWN = 8;
/** The last few picks and switches, newest first (the log only grows by a line per chat). */
function recentAutoLog() {
	try {
		const lines = readFileSync(AUTO_LOG, "utf8").trim().split("\n").slice(-AUTO_LOG_SHOWN);
		return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
	} catch {
		return [];
	}
}
function connectAutoProvider() {
	connectAuto({ script: AUTO_SCRIPT, zcodeBin: ZCODE_BIN });
	logAction("connect     ZCode · Auto");
}
function disconnectAutoProvider() {
	disconnectAuto();
	logAction("disconnect  ZCode · Auto");
}

async function findAccount(key) {
	const a = (await readAccounts(false)).find((x) => x.key === key);
	if (!a) throw new Error("unknown account");
	return a;
}

async function connect(key) {
	const a = await findAccount(key);
	// The nickname (if one is set) becomes the provider name; existing
	// providers are never renamed by this, only new connects use it.
	const id = connectAccount(a, { displayName: providerName(a), ...connectInfo() });
	logAction(`connect     ${a.key} (${a.user?.name ?? "?"}) -> T3 provider ${id}`);
}

/** T3 provider display name for an account: its nickname when one is set, else the account name. */
function providerName(a) {
	const label = DEMO ? (demo?.labels?.[a.key] ?? null) : readLabel(a.key);
	return label ? `ZCode · ${label}` : `ZCode · ${a.user?.name || a.key}`;
}

async function disconnect(key) {
	const a = await findAccount(key);
	disconnectAccount(a);
	logAction(`disconnect  ${a.key} (${a.user?.name ?? "?"})`);
}

async function removeAccount(key) {
	const a = await findAccount(key);
	disconnectAccount(a);
	if (a.isMain) {
		// Signing out leaves ~/.zcode itself alone: the ZCode app's own config
		// (skills, provider runtime, settings) lives there. Without credentials
		// discovery stops listing the tree.
		const credentials = path.join(MAIN_TREE, "v2", "credentials.json");
		deleteCredentialKey(credentials);
		try {
			unlinkSync(credentials);
		} catch {}
	} else {
		removeAccountFiles(path.dirname(a.tree));
	}
	logAction(`remove      ${a.key} (${a.user?.name ?? "?"} ${a.user?.email ?? ""}) ${a.isMain ? "signed out, ~/.zcode kept" : `folder ${path.dirname(a.tree)}`}`);
	cache = null;
}

/* Default browser, read once from what the OS records (the Windows registry's
   https handler, macOS LaunchServices); a known installed browser stands in
   when the default is a picker or something unknown. */
const BROWSERS = {
	"chrome.exe": { name: "Chrome", flag: "--incognito", privateName: "Chrome incognito" },
	"msedge.exe": { name: "Edge", flag: "--inprivate", privateName: "Edge InPrivate" },
	"firefox.exe": { name: "Firefox", flag: "-private-window", privateName: "a Firefox private window" },
	"brave.exe": { name: "Brave", flag: "--incognito", privateName: "a Brave private window" },
	"vivaldi.exe": { name: "Vivaldi", flag: "--incognito", privateName: "a Vivaldi private window" },
	"opera.exe": { name: "Opera", flag: "--private", privateName: "an Opera private window" },
};
// Where browsers install, in the order used when the default isn't a browser itself (a picker app like BrowserPicker).
const INSTALLED = [
	"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
	"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
	path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
	"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
	"C:\\Program Files\\Mozilla Firefox\\firefox.exe",
	"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
	"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];
// macOS apps and their private-window flag, in the order used when the default
// handler is not one of them (Safari, or an unknown bundle id).
const MAC_APPS = [
	{ bundle: "com.google.chrome", app: "Google Chrome", name: "Chrome", flag: "--incognito", privateName: "Chrome incognito" },
	{ bundle: "com.microsoft.edgemac", app: "Microsoft Edge", name: "Edge", flag: "--inprivate", privateName: "Edge InPrivate" },
	{ bundle: "com.brave.browser", app: "Brave Browser", name: "Brave", flag: "--incognito", privateName: "a Brave private window" },
	{ bundle: "org.mozilla.firefox", app: "Firefox", name: "Firefox", flag: "-private-window", privateName: "a Firefox private window" },
	{ bundle: "com.operasoftware.opera", app: "Opera", name: "Opera", flag: "--private", privateName: "an Opera private window" },
	{ bundle: "com.vivaldi.vivaldi", app: "Vivaldi", name: "Vivaldi", flag: "--incognito", privateName: "a Vivaldi private window" },
];
function macAppPath(b) {
	for (const dir of ["/Applications", path.join(os.homedir(), "Applications")]) {
		const p = path.join(dir, `${b.app}.app`);
		if (existsSync(p)) return p;
	}
	return null;
}
/** The bundle id macOS launches for https links, best effort from LaunchServices. */
function macDefaultBundle() {
	try {
		const out = execFileSync("defaults", ["read", "com.apple.LaunchServices/com.apple.launchservices.secure", "LSHandlers"], { encoding: "utf8", timeout: 5000 });
		for (const block of out.matchAll(/\{[^{}]*LSHandlerURLScheme = https[^{}]*\}/g)) {
			const hit = block[0].match(/LSHandlerRole(?:All|Viewer) = "([^"]+)"/);
			if (hit) return hit[1].toLowerCase();
		}
	} catch {}
	return null;
}
let browserInfo = null; // { name, privateName, exe, flag }
// Started at load; the login routes await it so the button labels never depend on timing.
const browserReady = DEMO ? Promise.resolve() : detectBrowser().then((b) => (browserInfo = b), () => {});

function regValue(key, name) {
	return new Promise((resolve) => {
		const args = name ? ["query", key, "/v", name] : ["query", key, "/ve"];
		execFile("reg.exe", args, { windowsHide: true, timeout: 5000 }, (err, out) => {
			const m = !err && String(out).match(/REG_(?:EXPAND_)?SZ\s+(.*)/);
			resolve(m ? m[1].trim() : null);
		});
	});
}

async function detectBrowser() {
	if (MAC) {
		const bundle = macDefaultBundle();
		const picked = (bundle && MAC_APPS.find((a) => a.bundle === bundle)) || MAC_APPS.find((a) => macAppPath(a));
		if (!picked) return { name: "your browser", privateName: null, exe: null, flag: null };
		const exe = macAppPath(picked);
		return { name: picked.name, privateName: exe ? picked.privateName : null, exe, flag: picked.flag };
	}
	const progId = await regValue("HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "ProgId");
	const command = progId ? await regValue(`HKCR\\${progId}\\shell\\open\\command`) : null;
	const exe = command?.match(/^"([^"]+)"|^(\S+)/)?.slice(1).find(Boolean) ?? null;
	const known = exe && BROWSERS[path.basename(exe).toLowerCase()];
	if (known && existsSync(exe)) return { ...known, exe };
	const installed = INSTALLED.find(existsSync);
	if (installed) return { ...BROWSERS[path.basename(installed).toLowerCase()], exe: installed };
	return { name: "your browser", privateName: null, exe: null, flag: null };
}

const browserLabels = () => (browserInfo ? { name: browserInfo.name, privateName: browserInfo.privateName } : null);

/** Open the sign-in link in the default browser, normal or private. Argument arrays, no shell (see spawnLoginCli). */
function openInBrowser(mode) {
	if (login?.state !== "waiting" || !login.url) throw new Error("No sign-in link yet");
	const b = browserInfo ?? { name: "your browser" };
	const session = login;
	const launch = (exe, args) => {
		if (NO_BROWSER) return; // tests: the flow runs, no real browser
		const child = spawn(exe, args, { detached: true, stdio: "ignore" });
		// A browser that fails to start must not take the server down; the link stays there to copy.
		child.on("error", (e) => {
			session.message = "Couldn't open the browser. Copy the link and sign in with the account you want to add.";
			logAction(`sign-in     open failed (${String(e.message).slice(0, 120)})`);
		});
		child.unref();
	};
	if (mode === "private") {
		if (!b.exe || !b.privateName) {
			logAction(`sign-in     open refused (${b.name} has no private window)`);
			throw new Error("No private window available. Copy the link instead.");
		}
		if (MAC) launch("open", ["-n", "-a", b.exe, "--args", b.flag, login.url]);
		else launch(b.exe, [b.flag, login.url]);
		login.message = `Opened in ${b.privateName}. Sign in there with the account you want to add.`;
	} else {
		// The named browser directly; the OS default handler only when none was found.
		if (MAC) launch("open", b.exe ? ["-a", b.exe, login.url] : [login.url]);
		else if (b.exe) launch(b.exe, [login.url]);
		else launch("C:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", login.url]);
		login.message = `Opened in ${b.name}. Sign in there with the account you want to add. If ${b.name} is already signed in to another Z.AI account, use ${b.privateName ? `Open in ${b.privateName.replace(/^an? /, "")}` : "a private window"} instead.`;
	}
	logAction(`sign-in     open (${b.name}${mode === "private" ? " private" : ""})`);
	return mode;
}

function cancelLogin() {
	if (login?.state === "waiting") {
		login.state = "cancelled";
		login.message = "Sign-in cancelled.";
		clearTimeout(login.timer);
		logAction(`sign-in     cancel (${path.basename(login.folder)})`);
		try {
			login.proc.kill();
		} catch {}
		cleanupFolder(login.folder);
	}
}

/* ---------------- demo mode (ZCA_DEMO=1) ---------------- */
let demo = null;
/** Demo only: a manual refresh burns ~1% of every balance (and appends a
 * history reading), so the app's number/bars animations have a real change to
 * animate. Automatic refreshes leave the data untouched. */
function demoBurn() {
	const now = Date.now();
	for (const a of demo.accounts) {
		for (const b of a.balances ?? []) {
			if (b.total <= 0 || b.remaining <= 0) continue;
			b.remaining = Math.max(0, b.remaining - Math.max(1, Math.round(b.total * 0.01)));
			b.used = b.total - b.remaining;
			const pts = demo.history[`${a.key}|${b.id}`];
			if (pts) {
				pts.push([now, b.total ? Math.max(0, Math.min(1, b.remaining / b.total)) : 0]);
				if (pts.length > 1500) pts.splice(0, pts.length - 1500);
			}
		}
	}
}
const DEMO_LOGIN_URL = "https://chat.z.ai/api/oauth/authorize?client_id=demo&redirect_uri=https://zcode.z.ai/api/v1/oauth/cli/callback/zai&state=demo&response_type=code";
const DEMO_BROWSER = { name: "Chrome", privateName: "Chrome incognito" };
function demoApi(req, res, url) {
	demo ??= { ...demoState(), login: { state: "idle" }, labels: {} }; // nicknames and the Auto provider stay in memory here
	const key = url.searchParams.get("key") ?? "";
	const acct = demo.accounts.find((a) => a.key === key);
	const p = url.pathname;
	const post = req.method === "POST";
	if (p === "/api/accounts") {
		if (url.searchParams.get("refresh") === "1") demoBurn(); // a manual refresh uses some quota, so figures change
		return json(res, 200, { accounts: demo.accounts.map((a) => ({ ...a, label: demo.labels[a.key] ?? null })), history: demo.history, connect: connectInfo(), auto: demo.auto, at: Date.now(), nextAt: Date.now() + settings.refreshSec * 1000, demo: true });
	}
	if ((p === "/api/auto/connect" || p === "/api/auto/disconnect") && post) {
		demo.auto = { ...demo.auto, connected: p.endsWith("/connect"), enabled: true };
		return json(res, 200, { ok: true });
	}
	if (p === "/api/connect" && post && acct) {
		acct.t3 = { connected: true, instanceId: `zcodeAcct_${key}`, displayName: providerName(acct), enabled: true, ours: true };
		return json(res, 200, { ok: true });
	}
	if (p === "/api/disconnect" && post && acct) {
		acct.t3 = { connected: false };
		return json(res, 200, { ok: true });
	}
	if (p === "/api/label" && post) {
		if (!key) return json(res, 400, { error: "missing key" });
		const raw = url.searchParams.get("name");
		if (raw === null) return json(res, 400, { error: "missing name" });
		if (!acct) return json(res, 404, { error: "unknown account" });
		const name = normalizeLabel(raw);
		if (name) demo.labels[key] = name;
		else delete demo.labels[key];
		return json(res, 200, { ok: true, key, name });
	}
	if (p === "/api/remove" && post && acct) {
		demo.accounts = demo.accounts.filter((a) => a !== acct);
		return json(res, 200, { ok: true });
	}
	if (p === "/api/login/warm" && post) return json(res, 200, { ok: true, browser: DEMO_BROWSER });
	if (p === "/api/login/start" && post) {
		demo.login = { state: "waiting", message: "Opened in Chrome. Sign in there with the account you want to add. If Chrome is already signed in to another Z.AI account, use Open in Chrome incognito instead.", url: DEMO_LOGIN_URL, browser: DEMO_BROWSER };
		// Simulate the user finishing sign-in after 6 s.
		setTimeout(() => {
			if (demo.login.state !== "waiting") return;
			const added = { ...demoState().accounts[1], key: `acct-demo-new-${Date.now()}`, user: { id: `u-new-${Date.now()}`, name: "Demo New", email: "new.demo@example.com" }, t3: { connected: true, instanceId: "zcodeAcct_demo_new", enabled: true, ours: true } };
			added.t3.displayName = providerName(added);
			demo.accounts.push(added);
			demo.login = { state: "done", message: `Added Demo New (new.demo@example.com) and connected it to T3 Code as "${added.t3.displayName}".` };
		}, 6000);
		return json(res, 200, demo.login);
	}
	if (p === "/api/login/status") return json(res, 200, demo.login);
	if (p === "/api/login/open" && post) {
		// Nothing really opens in demo mode; the message is what a real open would say.
		if (demo.login.state === "waiting") {
			demo.login.message = url.searchParams.get("mode") === "private"
				? "Opened in Chrome incognito. Sign in there with the account you want to add."
				: "Opened in Chrome. Sign in there with the account you want to add. If Chrome is already signed in to another Z.AI account, use Open in Chrome incognito instead.";
		}
		return json(res, 200, demo.login);
	}
	if (p === "/api/login/cancel" && post) {
		demo.login = { state: "cancelled", message: "Sign-in cancelled." };
		return json(res, 200, demo.login);
	}
	if (p === "/api/ping") return json(res, 200, { ok: true });
	return json(res, 404, { error: "not found" });
}

/* ---------------- http ---------------- */
let lastPing = Date.now();
const json = (res, code, body) => {
	res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
	res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	const hostOk = req.headers.host === `127.0.0.1:${PORT}` || req.headers.host === `localhost:${PORT}`;
	if (!hostOk) return json(res, 403, { error: "bad host" });
	if (url.pathname === "/") {
		lastPing = Date.now();
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
		return res.end(readFileSync(path.join(HERE, "accounts-app.html"), "utf8").replace("__TOKEN__", TOKEN).replace("__PLATFORM__", process.platform));
	}
	if (url.pathname.startsWith("/static/")) {
		let rel = "";
		try {
			rel = path.normalize(decodeURIComponent(url.pathname.slice(8)));
		} catch {
			return json(res, 404, { error: "not found" });
		}
		// Assets only: never dotfiles (.gitignore, .hidden) or the .mjs sources.
		if (rel.startsWith("..") || path.isAbsolute(rel) || /(^|[\\/])\./.test(rel) || path.extname(rel).toLowerCase() === ".mjs") {
			return json(res, 404, { error: "not found" });
		}
		const file = path.join(STATIC_DIR, rel);
		if (!file.startsWith(STATIC_DIR + path.sep) || !existsSync(file) || statSync(file).isDirectory()) return json(res, 404, { error: "not found" });
		res.writeHead(200, { "Content-Type": STATIC_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream", "Cache-Control": "no-store" });
		return res.end(readFileSync(file));
	}
	if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
	if (req.headers["x-app-token"] !== TOKEN) return json(res, 403, { error: "bad token" });
	lastPing = Date.now();
	if (url.pathname === "/api/settings") {
		// GET returns the settings; POST ?key=value&… changes the given ones (demo mode keeps them in memory).
		if (req.method !== "POST") return json(res, 200, settings);
		try {
			return json(res, 200, await changeSettings(Object.fromEntries(url.searchParams)));
		} catch (e) {
			return json(res, 500, { error: String(e?.message ?? e), settings });
		}
	}
	if (DEMO) return demoApi(req, res, url);
	try {
		// Self-update (updater.mjs). Demo mode returned above, so a demo window
		// never reaches these: no update UI, no update network calls.
		if (url.pathname.startsWith("/api/update/")) {
			if (url.pathname === "/api/update/status") return json(res, 200, updateStatus());
			if (url.pathname === "/api/update/check" && req.method === "POST") return json(res, 200, await checkUpdate());
			if (url.pathname === "/api/update/apply" && req.method === "POST") {
				// The swap renames the app directory: let go of the helpers that run
				// with their cwd inside it. Both come back on their own after the
				// restart (syncTray at start); the swap defers to that start anyway
				// when something else keeps the folder busy.
				stopTray();
				dropStandby();
				return json(res, 200, installUpdate());
			}
			if (url.pathname === "/api/update/restart" && req.method === "POST") {
				json(res, 200, { ok: true });
				// Let the answer reach the page first, then hand the port over.
				setTimeout(() => {
					try { stopTray(); } catch {}
					try { restartApp({ server }); } catch {}
				}, 300);
				return;
			}
			return json(res, 404, { error: "not found" });
		}
		if (url.pathname === "/api/accounts") {
			const accounts = await readAccounts(url.searchParams.get("refresh") === "1");
			const t3 = t3Status(accounts);
			const labels = readLabels();
			const { history, used } = readHistory();
			return json(res, 200, {
				// A duplicate folder reads the same balances as its original, so its use belongs to the original only.
				accounts: accounts.map((a) => ({ ...a, t3: t3[a.key] ?? { connected: false }, label: labels[a.key] ?? null, lastUsed: a.duplicateOf ? null : (used[a.key] ?? null) })),
				history,
				connect: connectInfo(),
				auto: { ...autoStatus(), log: recentAutoLog() },
				at: cache?.at ?? Date.now(),
				nextAt: nextAt(), // the page asks again just after this
			});
		}
		const key = url.searchParams.get("key") ?? "";
		if (url.pathname === "/api/label" && req.method === "POST") {
			if (!key) return json(res, 400, { error: "missing key" });
			const raw = url.searchParams.get("name");
			if (raw === null) return json(res, 400, { error: "missing name" });
			if (!(await readAccounts(false)).some((a) => a.key === key)) return json(res, 404, { error: "unknown account" });
			return json(res, 200, { ok: true, key, name: setLabel(key, raw) }); // 500 via the catch below if the disk write fails
		}
		if (url.pathname === "/api/connect" && req.method === "POST") {
			await connect(key);
			return json(res, 200, { ok: true });
		}
		if (url.pathname === "/api/disconnect" && req.method === "POST") {
			await disconnect(key);
			return json(res, 200, { ok: true });
		}
		if (url.pathname === "/api/auto/connect" && req.method === "POST") {
			connectAutoProvider();
			return json(res, 200, { ok: true });
		}
		if (url.pathname === "/api/auto/disconnect" && req.method === "POST") {
			disconnectAutoProvider();
			return json(res, 200, { ok: true });
		}
		if (url.pathname === "/api/remove" && req.method === "POST") {
			await removeAccount(key);
			return json(res, 200, { ok: true });
		}
		if (url.pathname.startsWith("/api/login/")) await browserReady;
		if (url.pathname === "/api/login/warm" && req.method === "POST") {
			warmLogin();
			return json(res, 200, { ok: true, browser: browserLabels() });
		}
		if (url.pathname === "/api/login/start" && req.method === "POST") {
			const s = startLogin();
			return json(res, 200, { state: s.state, message: s.message, url: s.url, browser: browserLabels() });
		}
		if (url.pathname === "/api/login/status") {
			return json(res, 200, login ? { state: login.state, message: login.message, url: login.url, browser: browserLabels() } : { state: "idle", browser: browserLabels() });
		}
		if (url.pathname === "/api/login/open" && req.method === "POST") {
			openInBrowser(url.searchParams.get("mode") === "private" ? "private" : "default");
			return json(res, 200, { state: login.state, message: login.message, url: login.url, browser: browserLabels() });
		}
		if (url.pathname === "/api/login/cancel" && req.method === "POST") {
			cancelLogin();
			return json(res, 200, { state: login?.state ?? "idle" });
		}
		if (url.pathname === "/api/ping") return json(res, 200, { ok: true });
		return json(res, 404, { error: "not found" });
	} catch (e) {
		return json(res, 500, { error: String(e?.message ?? e) });
	}
});

/** Remove sign-in folders abandoned by an earlier run (app closed mid sign-in): acct-* with no credentials. */
function sweepAbandonedSignIns() {
	let names = [];
	try {
		names = readdirSync(ACCOUNTS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("acct-")).map((d) => d.name);
	} catch {}
	for (const name of names) {
		const folder = path.join(ACCOUNTS_ROOT, name);
		if (existsSync(path.join(folder, ".zcode", "v2", "credentials.json"))) continue;
		cleanupFolder(folder);
		logAction(`sweep       ${name} (sign-in never finished)`);
	}
}

/* ---------------- tray icon (Windows) / keep running (macOS): settings.closeToTray, or --tray ---------------- */
let tray = null;
// macOS has no tray icon helper: "Keep running" only keeps the server up after
// the window closes, and the launcher or login item brings the window back.
const MAC_KEEPALIVE = { keepalive: true };
// --tray (start at sign-in) shows the icon until a window first opens on
// Windows, and keeps the server up from the start on macOS; after a window
// opens, "When I close the window" decides, like any other start. --no-open
// (tests, scripts) and demo mode never show one unless --tray asks.
let windowOpened = false;
const trayWanted = () => (TRAY_START && !windowOpened) || (settings.closeToTray && (TRAY_START || (!NO_OPEN && !DEMO)));
/** Start or stop the tray helper (tray.ps1, Windows) to match the settings. It reports "open" / "quit" on stdout. */
function syncTray() {
	if (MAC) return void (tray = trayWanted() ? MAC_KEEPALIVE : null);
	if (trayWanted() && !tray) {
		// stdin is a pipe the icon watches: closing it (stopTray, or this process dying) makes the icon hide itself and exit.
		const child = spawn("powershell.exe", ["-STA", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(HERE, "tray.ps1"), "-ParentPid", String(process.pid), "-Icon", path.join(STATIC_DIR, "icon.ico")], {
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		tray = child;
		child.on("error", () => { if (tray === child) tray = null; });
		child.stdin.on("error", () => {});
		child.on("exit", () => { if (tray === child) tray = null; });
		let errBuf = "";
		child.stderr.on("data", (d) => {
			errBuf += d;
			for (let i; (i = errBuf.indexOf("\n")) >= 0; errBuf = errBuf.slice(i + 1)) {
				const line = errBuf.slice(0, i).trim();
				if (line) logAction(`tray-err    ${line}`);
			}
		});
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
				const word = buf.slice(0, i).trim();
				if (word === "open") openWindow();
				if (word === "quit") {
					cancelLogin(); // don't leave a sign-in tool running
					stopTray();
					process.exit(0);
				}
			}
		});
	} else if (!trayWanted() && tray) {
		stopTray();
	}
}
/** Close the icon's stdin; it hides itself (no ghost icon, unlike killing it) and exits. */
function stopTray() {
	const t = tray;
	tray = null;
	try { t?.stdin?.end?.(); } catch {}
}

/* ---------------- start with Windows (HKCU Run key) / start at login (macOS LaunchAgent) ---------------- */
// ZCA_RUN_KEY and ZCA_LAUNCH_PLIST point the tests at scratch locations; never set them in normal use.
const RUN_KEY = process.env.ZCA_RUN_KEY || "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_NAME = "ZCode Accounts";
const LAUNCH_PLIST = process.env.ZCA_LAUNCH_PLIST || path.join(os.homedir(), "Library", "LaunchAgents", "com.zcode.accounts-hub.plist");
const LAUNCH_LABEL = "com.zcode.accounts-hub";
const START_NAME = MAC ? "Start at login" : "Start with Windows";
const xmlEsc = (s) => s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);

/** Write (on) or remove (off) the Run value. It points at this copy of the app, so it is rewritten at every start while on. */
function setStartWithWindows(on) {
	if (MAC) return setLaunchAgent(on);
	return new Promise((resolve, reject) => {
		const command = `"${path.join(process.env.WINDIR ?? "C:\\Windows", "System32", "wscript.exe")}" "${path.join(HERE, "ZCode Accounts.vbs")}" --tray`;
		const args = on ? ["add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", command, "/f"] : ["delete", RUN_KEY, "/v", RUN_NAME, "/f"];
		execFile("reg.exe", args, { windowsHide: true, timeout: 5000 }, (err, _out, errText) => {
			// Deleting a value that isn't there is fine.
			if (err && on) return reject(new Error(`Couldn't turn on ${START_NAME}: ` + String(errText || err.message).trim()));
			resolve();
		});
	});
}

/**
 * macOS login item: a LaunchAgent that runs this copy of the app with --tray
 * (background server, no window) at sign-in. Written and loaded here, removed
 * and unloaded when turned off, so no installer step is needed.
 */
function setLaunchAgent(on) {
	return new Promise((resolve, reject) => {
		if (!on) {
			// Unloading first keeps a rewritten plist from loading twice.
			execFile("launchctl", ["unload", LAUNCH_PLIST], { timeout: 5000 }, () => {
				try { unlinkSync(LAUNCH_PLIST); } catch {}
				resolve();
			});
			return;
		}
		const plist = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
			'<plist version="1.0">',
			"<dict>",
			`\t<key>Label</key><string>${LAUNCH_LABEL}</string>`,
			"\t<key>ProgramArguments</key>",
			"\t<array>",
			`\t\t<string>${xmlEsc(nodeCommand())}</string>`,
			`\t\t<string>${xmlEsc(path.join(HERE, "accounts-app.mjs"))}</string>`,
			"\t\t<string>--tray</string>",
			"\t</array>",
			`\t<key>WorkingDirectory</key><string>${xmlEsc(HERE)}</string>`,
			"\t<key>RunAtLoad</key><true/>",
			`\t<key>StandardOutPath</key><string>${xmlEsc(path.join(ACCOUNTS_ROOT, "launch.log"))}</string>`,
			`\t<key>StandardErrorPath</key><string>${xmlEsc(path.join(ACCOUNTS_ROOT, "launch.log"))}</string>`,
			"</dict>",
			"</plist>",
			"",
		].join("\n");
		try {
			mkdirSync(path.dirname(LAUNCH_PLIST), { recursive: true });
			writeFileSync(LAUNCH_PLIST, plist, "utf8");
		} catch (e) {
			return reject(new Error(`Couldn't turn on ${START_NAME}: ` + String(e?.message ?? e)));
		}
		execFile("launchctl", ["load", LAUNCH_PLIST], { timeout: 5000 }, (err, _out, errText) => {
			if (err) return reject(new Error(`Couldn't turn on ${START_NAME}: ` + String(errText || err.message).trim()));
			resolve();
		});
	});
}

// One change at a time: two quick clicks must not run reg add and reg delete side by side.
let settingsQueue = Promise.resolve();
function changeSettings(change) {
	const run = settingsQueue.then(() => applySettings(change));
	settingsQueue = run.catch(() => {});
	return run;
}
async function applySettings(change) {
	const prev = settings;
	const next = { ...settings, ...cleanSettings(change) };
	if (DEMO) return (settings = next);
	// The login item first: if it can't be written, nothing is saved and the checkbox stays as it was.
	if (next.startWithWindows !== prev.startWithWindows) await setStartWithWindows(next.startWithWindows);
	settings = writeSettings(change);
	if (settings.refreshSec !== prev.refreshSec) scheduleRefresh();
	if (settings.closeToTray !== prev.closeToTray) syncTray();
	logAction(`settings    ${JSON.stringify(cleanSettings(change))}`);
	return settings;
}

let lastOpenAt = 0;
function openWindow() {
	// A double click on the tray icon sends "open" twice: one window is enough.
	if (Date.now() - lastOpenAt < 2000) return;
	lastOpenAt = Date.now();
	if (!windowOpened) {
		windowOpened = true;
		syncTray(); // a --tray start hands the icon over to "When I close the window"
	}
	const edge = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);
	const target = `http://127.0.0.1:${PORT}/`;
	if (MAC) {
		// A Chromium app window when one is installed, the default browser otherwise.
		const app = ["/Applications/Google Chrome.app", "/Applications/Microsoft Edge.app", "/Applications/Brave Browser.app", "/Applications/Vivaldi.app"].find(existsSync);
		if (app) {
			const profile = path.join(HERE, "window-profile");
			spawn("open", ["-n", "-a", app, "--args", `--app=${target}`, "--window-size=480,820", `--user-data-dir=${profile}`, "--no-first-run"], { detached: true, stdio: "ignore" }).unref();
		} else {
			spawn("open", [target], { detached: true, stdio: "ignore" }).unref();
		}
		return;
	}
	if (edge) {
		// The profile lives outside the app tree: a running window would hold the
		// app directory open and block the self-update swap. Demo keeps its
		// throwaway profile in the tree, since demo mode touches no real files.
		const profile = path.join(DEMO ? HERE : ACCOUNTS_ROOT, "window-profile");
		spawn(edge, [`--app=${target}`, "--window-size=480,820", `--user-data-dir=${profile}`, "--no-first-run"], { detached: true, stdio: "ignore" }).unref();
	} else {
		spawn("cmd", ["/c", "start", "", target], { detached: true, stdio: "ignore", windowsHide: true }).unref();
	}
}

// A standby sign-in must not outlive the app. Its exit handler can't run once
// the app is exiting, so the empty folder goes here (best effort; a folder the
// CLI still holds is swept on the next start).
process.on("exit", () => {
	const s = standby;
	dropStandby();
	if (s) cleanupFolder(s.folder);
	stopTray(); // the pipe also closes by itself when this process ends, so the icon goes either way
});

let listenRetries = 0;
server.on("error", (e) => {
	if (e.code === "EADDRINUSE" && process.env.ZCA_UPDATER_RESTART === "1" && listenRetries++ < 10) {
		// A self-update restart hands the port over: the old copy may still be
		// letting go, so try again before giving up on it.
		setTimeout(() => server.listen(PORT, "127.0.0.1"), 1000);
		return;
	}
	if (e.code === "EADDRINUSE") {
		// Already running (maybe in the tray): just bring up another window on it.
		if (!NO_OPEN) openWindow();
		setTimeout(() => process.exit(0), 500);
	} else {
		console.error(e);
		process.exit(1);
	}
});
server.listen(PORT, "127.0.0.1", () => {
	console.log(`ZCode Accounts on http://127.0.0.1:${PORT}/${DEMO ? "  (DEMO MODE, made-up accounts)" : ""}`);
	if (!DEMO) {
		const deferredSwap = consumePendingUpdate(); // finish a swap deferred by applyUpdate (something held the app folder open)
		if (deferredSwap.applied) logAction(`update      finished the deferred swap at start -> ${deferredSwap.version}`);
		else if (deferredSwap.error) logAction(`update      deferred swap still blocked: ${deferredSwap.error}`);
		sweepAbandonedSignIns();
		trimHistory();
		readAccounts(true).catch(() => {}); // first reading; it schedules the next one
		if (settings.startWithWindows) setStartWithWindows(true).catch(() => {}); // keep the Run value pointing at this copy
	}
	if (process.env.ZCA_UPDATER_RESTART === "1") {
		// Self-update handover: the window that pressed Restart is still open and
		// pointed at this port, and its page reloads itself once this server is up
		// (restartAppFlow in the page). Opening another window here is what left
		// two of them on screen after every update.
		windowOpened = true;
	} else if (!NO_OPEN) {
		openWindow();
	}
	syncTray();
	setInterval(() => {
		if (standby && Date.now() - standby.startedAt > WARM_MAX_MS) dropStandby();
		// In the tray the app stays up after the window closes; otherwise it exits once nothing has called for a while.
		if (!tray && Date.now() - lastPing > IDLE_EXIT_MS && login?.state !== "waiting") process.exit(0);
	}, 15_000).unref();
});
