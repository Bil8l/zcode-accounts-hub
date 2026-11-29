/**
 * test-keyring-hook.mjs: the --import hook passed to every sign-in spawn
 * (keyring-resolve.mjs, see accounts-app.mjs) must load and register cleanly.
 * A broken hook killed `zcode login` before the CLI even started
 * ("ReferenceError: register is not defined"), which the Add account tab
 * surfaced as "Error: register is not defined". Loading the hook needs
 * nothing but Node, so this runs on every CI platform without the desktop
 * app.
 *
 * Usage: node hub/tools/test-keyring-hook.mjs   (exit code 0 = all passed)
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK_URL = pathToFileURL(path.resolve(HERE, "..", "..", "keyring-resolve.mjs")).href;

let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};

/** Run `node --import <hook> --eval ""` and collect its exit code and output. */
function loadHook() {
	return new Promise((resolve) => {
		const proc = spawn(process.execPath, ["--import", HOOK_URL, "--eval", ""], {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let out = "";
		proc.stdout.on("data", (c) => (out += c));
		proc.stderr.on("data", (c) => (out += c));
		proc.on("error", () => {}); // a failed spawn shows up in the exit check below
		proc.on("exit", (code) => resolve({ code, out }));
	});
}

const res = await loadHook();
check("the keyring hook loads without error", res.code === 0, res.out.trim().slice(0, 300));
check("no missing reference from the hook", res.code === 0 && !/not defined|Cannot find|ReferenceError/.test(res.out), res.out.trim().slice(0, 300));

if (failures.length) {
	console.error(`\n${failures.length} keyring hook check(s) failed`);
	process.exit(1);
}
console.log(`\nAll ${passed} keyring hook checks passed.`);
