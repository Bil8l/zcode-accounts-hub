/**
 * test-platform.mjs: the mac/Windows split in paths.mjs, checked by importing
 * it in child processes with a patched process.platform, plus the platform
 * neutral parts (bundledBuiltinTable, the keyring URL, the node command T3
 * Code gets) right here. Nothing outside temp folders is touched.
 *
 * Usage: node hub/tools/test-platform.mjs   (exit code 0 = all passed)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const PATHS_URL = pathToFileURL(path.join(HUB, "paths.mjs")).href;

let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};

/** Import hub/paths.mjs in a child that reports the given platform; its exports come back as JSON. */
function probePaths(platform) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "zca-plat-"));
	const file = path.join(dir, "probe.mjs");
	writeFileSync(file, [
		`Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`,
		`const p = await import(${JSON.stringify(PATHS_URL)});`,
		"console.log(JSON.stringify({",
		"  candidates: p.zcodeBinCandidates(),",
		"  dirs: p.globalModuleDirs(),",
		"  node: p.nodeCommand(),",
		"  missing: p.missingParts(),",
		"  keyring: p.KEYRING_INDEX_URL,",
		"}));",
	].join("\n"), "utf8");
	try {
		const out = execFileSync(process.execPath, [file], { encoding: "utf8", timeout: 15_000 });
		return JSON.parse(out.trim().split("\n").pop());
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/* macOS shapes (paths with backslashes here are what path.join makes on this machine) */
const mac = probePaths("darwin");
check("macOS looks for the ZCode CLI in /Applications first", mac.candidates[0] === "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs", JSON.stringify(mac.candidates));
check("macOS also checks ~/Applications", mac.candidates[1] === path.join(os.homedir(), "Applications", "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"));
check("macOS looks in Homebrew's and the system's global node_modules", mac.dirs.includes("/opt/homebrew/lib/node_modules") && mac.dirs.includes("/usr/local/lib/node_modules"));
check("macOS never leaves the bare \"node\" in T3's settings", typeof mac.node === "string" && mac.node !== "node", mac.node);
check("macOS missing-parts text says how to install the bridge", mac.missing.some((m) => m.includes("npm install -g zcode-acp-server")), JSON.stringify(mac.missing));

/* Windows shapes unchanged */
const win = probePaths("win32");
check("Windows keeps the plain \"node\" command", win.node === "node", win.node);
check("Windows still looks in Program Files for the ZCode CLI", win.candidates[0]?.endsWith(path.join("ZCode", "resources", "glm", "zcode.cjs")), JSON.stringify(win.candidates));
check("Windows still checks the npm folder first", win.dirs[0]?.endsWith(path.join("npm", "node_modules")), JSON.stringify(win.dirs));
check("the keyring URL points at the bridge's @napi-rs/keyring", /^file:\/\/.+\/@napi-rs\/keyring\/index\.js$/.test(win.keyring), win.keyring);

/* bundledBuiltinTable is platform neutral: the table sits two levels up from the CLI */
{
	const dir = mkdtempSync(path.join(os.tmpdir(), "zca-plat-"));
	const bin = path.join(dir, "glm", "zcode.cjs");
	mkdirSync(path.dirname(bin), { recursive: true });
	writeFileSync(bin, "// stand-in\n", "utf8");
	const { bundledBuiltinTable } = await import(PATHS_URL);
	check("no provider table next to the CLI gives null", bundledBuiltinTable(bin) === null);
	const table = path.join(dir, "config", "provider", "zcode-builtin.json");
	mkdirSync(path.dirname(table), { recursive: true });
	writeFileSync(table, '{"revision": 1}', "utf8");
	check("the provider table next to the CLI is found", bundledBuiltinTable(bin) === table);
	rmSync(dir, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} platform checks passed.`);
process.exitCode = failures.length ? 1 : 0;
