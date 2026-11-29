/**
 * run-tests.mjs: CI helper. Discovers every hub/tools/test-*.mjs file and
 * runs them one by one with plain `node`, stopping at the first failure
 * (fail fast). No npm steps: the app stays zero-dependency. Kept
 * platform-neutral so it runs unchanged on every CI runner.
 *
 * New cross-platform tests are picked up automatically by the glob; no
 * registration needed. Tests CI does not run are listed in SKIP below (per
 * process.platform; add an entry there when you add a platform-specific or
 * timing-sensitive test, see CONTRIBUTING.md).
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB_TOOLS = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"hub",
	"tools",
);

// Tests CI does not run (local-only), by process.platform:
//  - test-motion.mjs: Windows-only paths (headless Edge), and
//    timing-sensitive: the "bars reach the new fraction" check polls with a
//    1.5 s window that failed ~half of the runs under load.
//  - test-tray.mjs: Windows-only (PowerShell + WinForms + Win32 messages),
//    also timing-sensitive: fixed 300 ms waits around clicks missed under
//    PowerShell cold-start/output latency (1 failure in 3 local runs).
//  - test-macos-bundle.mjs: heavy and gated (ZCA_MACOS_BUNDLE_FULL=1): it
//    builds the macOS bundles, which downloads the pinned Node runtimes.
//    CI runs it explicitly in the macos-bundle job of ci.yml instead of in
//    this glob.
// Run the first two locally (`node hub/tools/test-<name>.mjs`) when you
// touch the motion UI or the tray. Remove an entry here to bring a test
// back to CI once it is de-flaked.
const SKIP = {
	win32: ["test-motion.mjs", "test-tray.mjs", "test-macos-bundle.mjs"],
	darwin: ["test-motion.mjs", "test-tray.mjs", "test-macos-bundle.mjs"],
	linux: ["test-motion.mjs", "test-tray.mjs", "test-macos-bundle.mjs"],
};

const skipped = SKIP[process.platform] ?? [];
const tests = readdirSync(HUB_TOOLS)
	.filter((file) => file.startsWith("test-") && file.endsWith(".mjs"))
	.filter((file) => !skipped.includes(file))
	.sort();

if (tests.length === 0) {
	console.error("no hub/tools/test-*.mjs files found");
	process.exit(1);
}

if (skipped.length) {
	console.log(`CI skips (local-only): ${skipped.join(", ")}`);
}

for (const test of tests) {
	console.log(`\n=== ${test} ===`);
	const res = spawnSync(process.execPath, [path.join(HUB_TOOLS, test)], { stdio: "inherit" });
	if (res.status !== 0) {
		console.error(`\n${test} failed (exit ${res.status ?? res.signal})`);
		process.exit(1);
	}
}

console.log(`\nAll ${tests.length} test file(s) passed on ${process.platform}.`);
