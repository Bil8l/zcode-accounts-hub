/**
 * check-syntax.mjs: CI helper. Runs `node --check` over every tracked .mjs
 * file and exits non-zero if any of them has a syntax error. Kept
 * dependency-free and platform-neutral so it runs unchanged on every CI
 * runner (windows-latest, macos-latest, ubuntu-latest).
 */
import { spawnSync } from "node:child_process";

const git = spawnSync("git", ["ls-files", "--cached", "--", "*.mjs"], { encoding: "utf8" });
if (git.status !== 0) {
	console.error(git.stderr);
	process.exit(git.status ?? 1);
}
const files = git.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
if (files.length === 0) {
	console.error("no tracked .mjs files found");
	process.exit(1);
}

let failed = 0;
for (const file of files) {
	const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
	if (res.status !== 0) {
		failed++;
		console.error(`FAIL node --check ${file}\n${res.stderr}`);
	}
}
if (failed) {
	console.error(`\n${failed} file(s) failed the syntax check`);
	process.exit(1);
}
console.log(`node --check passed for ${files.length} tracked .mjs file(s)`);
