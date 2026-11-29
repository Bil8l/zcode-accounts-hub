/**
 * paths.mjs: where the programs this app drives live on this computer, on
 * Windows and on macOS:
 *   - the zcode-acp-server bridge (a global npm package),
 *   - the ZCode CLI (zcode.cjs) inside the ZCode desktop app,
 *   - the node command T3 Code and the login item should start.
 *
 * Kept free of heavy imports: balance-probe.mjs and keyring-resolve.mjs load
 * it in every short-lived process.
 *
 * Env overrides, for unusual installs and tests:
 *   ZCA_BRIDGE_DIR=<the zcode-acp-server package folder>
 *   ZCODE_BIN=<zcode.cjs>  (the same variable the bridge itself reads)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const HOME = os.homedir();
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const BRIDGE_PKG = "zcode-acp-server";

/** Folders a global `npm install -g` may have used, most likely first. */
export function globalModuleDirs() {
	const dirs = [];
	const prefix = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX;
	if (WIN) {
		dirs.push(path.join(process.env.APPDATA ?? path.join(HOME, "AppData", "Roaming"), "npm", "node_modules"));
		if (prefix) dirs.push(path.join(prefix, "node_modules"));
		dirs.push(path.join(path.dirname(process.execPath), "node_modules"));
		return dirs;
	}
	if (prefix) dirs.push(path.join(prefix, "lib", "node_modules"));
	// The node running this file (Homebrew, the nodejs.org installer, nvm, ...).
	dirs.push(path.join(path.dirname(path.dirname(process.execPath)), "lib", "node_modules"));
	dirs.push("/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules", path.join(HOME, ".npm-global", "lib", "node_modules"));
	// nvm: the bridge may have been installed under another node version than the one running now.
	try {
		const nvm = path.join(process.env.NVM_DIR ?? path.join(HOME, ".nvm"), "versions", "node");
		for (const v of readdirSync(nvm).sort().reverse()) dirs.push(path.join(nvm, v, "lib", "node_modules"));
	} catch {}
	return dirs;
}

/** `npm root -g`, asked only when no usual folder has the bridge (it costs a few hundred ms). */
function npmRoot() {
	try {
		const npm = WIN ? "npm.cmd" : path.join(path.dirname(process.execPath), "npm");
		return execFileSync(npm, ["root", "-g"], { encoding: "utf8", timeout: 5000, windowsHide: true, shell: WIN, stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return null;
	}
}

function findBridgeDir() {
	if (process.env.ZCA_BRIDGE_DIR) return path.resolve(process.env.ZCA_BRIDGE_DIR);
	const dirs = globalModuleDirs();
	const has = (d) => existsSync(path.join(d, BRIDGE_PKG, "dist", "index.js"));
	let found = dirs.find(has);
	if (!found) {
		const root = npmRoot();
		if (root && has(root)) found = root;
	}
	// Not installed: keep the most likely place, so error messages name a real path to install to.
	return path.join(found ?? dirs[0], BRIDGE_PKG);
}

/** Where the ZCode desktop app keeps its CLI on this platform, most likely first. */
export function zcodeBinCandidates() {
	if (WIN) {
		return [
			path.join(process.env.ProgramFiles ?? "C:\\Program Files", "ZCode", "resources", "glm", "zcode.cjs"),
			path.join(process.env.LOCALAPPDATA ?? path.join(HOME, "AppData", "Local"), "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
		];
	}
	if (MAC) {
		return [
			"/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
			path.join(HOME, "Applications", "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"),
		];
	}
	return ["/opt/ZCode/resources/glm/zcode.cjs", "/usr/share/zcode/resources/glm/zcode.cjs"];
}

function findZcodeBin() {
	const fromEnv = process.env.ZCODE_BIN?.trim();
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	const list = zcodeBinCandidates();
	return list.find((p) => existsSync(p)) ?? list[0];
}

export const BRIDGE_DIR = findBridgeDir();
export const BRIDGE = path.join(BRIDGE_DIR, "dist", "index.js");
/** file:// URL of the bridge's dist folder, ending in "/" (for dynamic import). */
export const BRIDGE_DIST_URL = pathToFileURL(path.join(BRIDGE_DIR, "dist")).href + "/";
/** The keyring module the bridge ships (the standalone CLI needs it to sign in, see keyring-resolve.mjs). */
export const KEYRING_INDEX_URL = pathToFileURL(path.join(BRIDGE_DIR, "node_modules", "@napi-rs", "keyring", "index.js")).href;
export const ZCODE_BIN = findZcodeBin();

/**
 * The provider table bundled with the desktop app, next to its CLI
 * (<resources>/glm/zcode.cjs -> <resources>/config/provider/zcode-builtin.json).
 */
export function bundledBuiltinTable(zcodeBin = ZCODE_BIN) {
	const file = path.join(path.dirname(path.dirname(zcodeBin)), "config", "provider", "zcode-builtin.json");
	return existsSync(file) ? file : null;
}

const realpath = (p) => {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
};

/**
 * The node command to write into T3 Code's settings and the login item.
 * Windows keeps the plain "node" (it is on PATH there). On macOS apps started
 * from the Dock or at login don't get the shell's PATH, so this is an
 * absolute path. Homebrew's own node path ends in a version folder that an
 * upgrade deletes, so its stable link (/opt/homebrew/bin/node) is used when it
 * points at the same file.
 */
export function nodeCommand() {
	if (WIN) return "node";
	const real = realpath(process.execPath);
	for (const link of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
		if (real && realpath(link) === real) return link;
	}
	return process.execPath;
}

/** What is missing for the app to work, in plain words (empty when all is there). */
export function missingParts() {
	const missing = [];
	if (!existsSync(ZCODE_BIN)) missing.push(`the ZCode desktop app (expected ${ZCODE_BIN})`);
	if (!existsSync(BRIDGE)) missing.push(`zcode-acp-server (install it with: npm install -g ${BRIDGE_PKG})`);
	return missing;
}
