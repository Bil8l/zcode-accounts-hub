/**
 * test-updater.mjs: updater.mjs with no real network: the release JSON, the
 * zip and SHA256SUMS.txt all come from a local http server, and every install
 * runs on throwaway directories (a fake "installed app" that gets updated in
 * place). Covers version compare, asset selection, checksum verification, and
 * staging / apply / backup / deferred-swap. Needs the system tar (bsdtar, part
 * of Windows 10 and macOS) to build the fixture zips.
 * Usage: node hub/tools/test-updater.mjs   (exit code 0 = all passed)
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { applyUpdate, checkUpdate, compareVersions, consumePendingUpdate, downloadAndPrepare, findRelease, getCurrentVersion, installUpdate, parseSums, parseVersion, sha256File, updateStatus, verifySums } from "../updater.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "zca-updater-"));
let lockProc = null; // the Windows cwd-lock child, killed on the way out whatever happens
let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** A fake installed app: VERSION, hub code and a .git that must survive an update. */
function makeAppTree(root, version) {
	mkdirSync(path.join(root, "hub", "static"), { recursive: true });
	mkdirSync(path.join(root, ".git"), { recursive: true });
	writeFileSync(path.join(root, "VERSION"), version + "\n");
	writeFileSync(path.join(root, "hub", "accounts-app.mjs"), `console.log("app ${version}");\n`);
	writeFileSync(path.join(root, "hub", "static", "app.js"), `// app ${version}\n`);
	writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
}
/** Zip without deps: the system tar (bsdtar writes zip by extension). wrap=true puts everything under one folder. */
function makeZip(srcDir, outZip, wrap = false) {
	const from = wrap ? path.dirname(srcDir) : srcDir;
	const items = wrap ? [path.basename(srcDir)] : ["VERSION", "hub", ".git"];
	execFileSync("tar", ["-a", "-cf", outZip, "-C", from, ...items], { windowsHide: true, stdio: "ignore" });
}

try {
	/* ---------- version compare ---------- */
	check("parseVersion: triple, v-prefix, prerelease; garbage refused", parseVersion("v1.2.3")?.patch === 3 && parseVersion("1.2.3-beta.1")?.pre.join(".") === "beta.1" && parseVersion("1.2") === null && parseVersion("") === null);
	check("compareVersions: patch and minor ordering", compareVersions("1.2.3", "1.2.4") === -1 && compareVersions("1.2.10", "1.2.9") === 1 && compareVersions("1.10.0", "1.9.99") === 1 && compareVersions("1.9.9", "2.0.0") === -1);
	check("compareVersions: v-prefix and equality", compareVersions("1.2.3", "v1.2.3") === 0);
	check("compareVersions: prerelease sorts before its release, identifiers per semver", compareVersions("1.3.0-rc.1", "1.3.0") === -1 && compareVersions("1.3.0-beta", "1.3.0-alpha") === 1 && compareVersions("1.3.0-2", "1.3.0-10") === -1 && compareVersions("1.3.0-rc.2", "1.3.0-rc.10") === -1);
	check("compareVersions: 0.0.0-dev is older than any release", compareVersions("0.0.0-dev", "0.0.1") === -1 && compareVersions("0.0.0-dev", "1.0.0") === -1);
	check("compareVersions: unparseable sorts before parseable, ties equal", compareVersions("not-a-version", "0.0.1") === -1 && compareVersions("x", "y") === 0);

	/* ---------- current version ---------- */
	const appTree = path.join(tmp, "installed-app");
	makeAppTree(appTree, "1.0.0");
	check("getCurrentVersion: the VERSION file, v-prefix stripped", getCurrentVersion(appTree) === "1.0.0");
	const noVersion = path.join(tmp, "no-version");
	mkdirSync(noVersion, { recursive: true });
	check("getCurrentVersion: 0.0.0-dev without a VERSION file", getCurrentVersion(noVersion) === "0.0.0-dev");
	writeFileSync(path.join(appTree, "VERSION"), "garbage\n");
	check("getCurrentVersion: a malformed VERSION falls back to 0.0.0-dev", getCurrentVersion(appTree) === "0.0.0-dev");
	writeFileSync(path.join(appTree, "VERSION"), "1.0.0\n");

	/* ---------- release asset selection ---------- */
	const assets = [
		{ name: "zcode-accounts-1.4.2.zip", browser_download_url: "URL/asset.zip" },
		{ name: "SHA256SUMS.txt", browser_download_url: "URL/sums.txt" },
		{ name: "source.tar.gz", browser_download_url: "URL/other" },
	];
	const found = findRelease({ tag_name: "v1.4.2", body: "notes", assets });
	check("findRelease: picks the contract asset by tag (no leading v)", found?.version === "1.4.2" && found?.asset.name === "zcode-accounts-1.4.2.zip" && found?.sums.name === "SHA256SUMS.txt");
	check("findRelease: drafts and prereleases are refused", findRelease({ tag_name: "v1.4.2", assets, draft: true }) === null && findRelease({ tag_name: "v1.4.2", assets, prerelease: true }) === null);
	check("findRelease: a release without the contract zip is refused", findRelease({ tag_name: "v2.0.0", assets: [{ name: "other.zip", browser_download_url: "u" }] }) === null);
	check("findRelease: a non-semver tag is refused", findRelease({ tag_name: "nightly-build", assets }) === null);
	check("findRelease: reports every asset name (the sums covers release artifacts)", same(found?.assetNames, ["zcode-accounts-1.4.2.zip", "SHA256SUMS.txt", "source.tar.gz"]));

	/* ---------- checksums ---------- */
	const sumsRead = parseSums(`${"a".repeat(64)}  one.zip\n${"b".repeat(64)} *hub/app.mjs\nnot-a-line\n`);
	check("parseSums: sha256sum format, text and binary markers", same([...sumsRead.entries()], [["one.zip", "a".repeat(64)], ["hub/app.mjs", "b".repeat(64)]]));

	/* ---------- the local http server (fake GitHub + fake CDN, no real network) ---------- */
	const newTree = path.join(tmp, "new-app"); // the update payload (version 1.4.2)
	makeAppTree(newTree, "1.4.2");
	writeFileSync(path.join(newTree, "hub", "extra-new.mjs"), "// new in 1.4.2\n");
	const flatZip = path.join(tmp, "flat.zip"); // content at the zip root
	const wrappedZip = path.join(tmp, "wrapped.zip"); // everything under one folder
	makeZip(newTree, flatZip);
	makeZip(newTree, wrappedZip, true);
	const flatBytes = readFileSync(flatZip);
	const wrappedBytes = readFileSync(wrappedZip);
	const sumsText = `${createHash("sha256").update(flatBytes).digest("hex")}  zcode-accounts-1.4.2.zip\n${sha256File(path.join(newTree, "hub", "accounts-app.mjs"))}  hub/accounts-app.mjs\n${sha256File(path.join(newTree, "VERSION"))}  VERSION\n`;
	const newTree15 = path.join(tmp, "new-app-15"); // a later payload for the deferred-swap test
	makeAppTree(newTree15, "1.5.0");
	const zip15 = path.join(tmp, "wrapped-15.zip");
	makeZip(newTree15, zip15, true);
	// The real release shape since build-installers.mjs: SHA256SUMS.txt covers the
	// release artifacts (the zip, the macOS bundle, the Windows setup), which live
	// beside the zip, never inside it. The artifact URLs point at /missing on
	// purpose: the updater must verify the zip it downloads and never fetch the
	// other artifacts.
	const newTree16 = path.join(tmp, "new-app-16"); // a later payload for the real-shape release
	makeAppTree(newTree16, "1.6.0");
	const zip16 = path.join(tmp, "flat-16.zip");
	makeZip(newTree16, zip16);
	const zip16Bytes = readFileSync(zip16);
	const macBytes = Buffer.from("fake macOS bundle");
	const exeBytes = Buffer.from("fake windows setup");
	const realSumsText = `${createHash("sha256").update(zip16Bytes).digest("hex")}  zcode-accounts-1.6.0.zip\n${createHash("sha256").update(macBytes).digest("hex")}  ZCode-Accounts-1.6.0-macOS.tar.gz\n${createHash("sha256").update(exeBytes).digest("hex")}  ZCode-Accounts-Setup-1.6.0.exe\n`;

	const server = http.createServer((req, res) => {
		// A connection reset mid-response (CI load, a client that stops reading)
		// is a race this test must ride out, not die on: swallow it server-side.
		req.on("error", () => {});
		res.on("error", () => {});
		const p = new URL(req.url, "http://x").pathname;
		const json = (obj) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
		const bytes = (buf, type) => { res.writeHead(200, { "content-type": type }); res.end(buf); };
		if (p === "/release.json") return json({ tag_name: "v1.4.2", body: "Fixes and the updater.", assets: [{ name: "zcode-accounts-1.4.2.zip", browser_download_url: `http://127.0.0.1:${port}/asset/zcode-accounts-1.4.2.zip` }, { name: "SHA256SUMS.txt", browser_download_url: `http://127.0.0.1:${port}/asset/SHA256SUMS.txt` }] });
		if (p === "/release-draft.json") return json({ tag_name: "v1.4.2", draft: true, assets });
		if (p === "/release-noasset.json") return json({ tag_name: "v2.0.0", assets: [{ name: "other.zip", browser_download_url: "u" }] });
		if (p === "/asset/zcode-accounts-1.4.2.zip") return bytes(flatBytes, "application/zip");
		if (p === "/asset/SHA256SUMS.txt") return bytes(sumsText, "text/plain");
		if (p === "/release-real.json") return json({ tag_name: "v1.6.0", body: "The real release shape: sums over the release artifacts.", assets: [{ name: "zcode-accounts-1.6.0.zip", browser_download_url: `http://127.0.0.1:${port}/asset/zcode-accounts-1.6.0.zip` }, { name: "ZCode-Accounts-1.6.0-macOS.tar.gz", browser_download_url: `http://127.0.0.1:${port}/missing` }, { name: "ZCode-Accounts-Setup-1.6.0.exe", browser_download_url: `http://127.0.0.1:${port}/missing` }, { name: "SHA256SUMS.txt", browser_download_url: `http://127.0.0.1:${port}/asset/SHA256SUMS-real.txt` }] });
		if (p === "/asset/zcode-accounts-1.6.0.zip") return bytes(zip16Bytes, "application/zip");
		if (p === "/asset/SHA256SUMS-real.txt") return bytes(realSumsText, "text/plain");
		if (p === "/asset-15") return bytes(readFileSync(zip15), "application/zip");
		if (p === "/redirect") { res.writeHead(302, { location: "/asset-15" }); return res.end(); }
		if (p === "/broken") return bytes(Buffer.from("this is not a zip"), "application/zip");
		res.writeHead(404);
		res.end("{}");
	});
	// and on the sockets themselves: a reset between requests must not crash
	// the test process either
	server.on("clientError", (err, socket) => { try { socket.destroy(); } catch {} });
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	server.unref(); // the test process must end when the checks are done, not when this server feels like it
	const port = server.address().port;
	const base = `http://127.0.0.1:${port}`;

	// a dead port, for the "unreachable API" case
	const deadServer = http.createServer(() => {});
	deadServer.on("clientError", (err, socket) => { try { socket.destroy(); } catch {} });
	await new Promise((r) => deadServer.listen(0, "127.0.0.1", r));
	const deadUrl = `http://127.0.0.1:${deadServer.address().port}/release.json`;
	await new Promise((r) => deadServer.close(r));

	/* ---------- checkUpdate ---------- */
	const st = await checkUpdate({ apiUrl: `${base}/release.json`, currentVersion: "1.0.0" });
	check("checkUpdate: reports the update with its download URL", st.state === "available" && st.latestVersion === "1.4.2" && st.downloadUrl.endsWith("/asset/zcode-accounts-1.4.2.zip") && st.sumsUrl.endsWith("/asset/SHA256SUMS.txt") && st.currentVersion === "1.0.0");
	check("checkUpdate: the same version is up to date", (await checkUpdate({ apiUrl: `${base}/release.json`, currentVersion: "1.4.2" })).state === "up-to-date");
	check("checkUpdate: a newer local version is up to date", (await checkUpdate({ apiUrl: `${base}/release.json`, currentVersion: "2.0.0" })).state === "up-to-date");
	check("checkUpdate: a draft release is an error, never an install", (await checkUpdate({ apiUrl: `${base}/release-draft.json`, currentVersion: "1.0.0" })).state === "error");
	check("checkUpdate: a release without the contract zip is an error", (await checkUpdate({ apiUrl: `${base}/release-noasset.json`, currentVersion: "1.0.0" })).state === "error");
	const stDead = await checkUpdate({ apiUrl: deadUrl, currentVersion: "1.0.0", timeoutMs: 2000 });
	check("checkUpdate: an unreachable API is a soft error, not a crash", stDead.state === "error" && !!stDead.error);

	/* ---------- checksum verification ---------- */
	let ok = false;
	try { verifySums({ sumsText, zipName: "zcode-accounts-1.4.2.zip", zipPath: flatZip }); ok = true; } catch {}
	check("verifySums: the matching zip passes", ok);
	ok = false;
	const tamperedZip = path.join(tmp, "tampered.zip");
	writeFileSync(tamperedZip, Buffer.concat([flatBytes, Buffer.from("x")]));
	try { verifySums({ sumsText, zipName: "zcode-accounts-1.4.2.zip", zipPath: tamperedZip }); } catch { ok = true; }
	check("verifySums: a tampered zip is refused", ok);
	ok = false;
	const outsideSums = `${"d".repeat(64)}  ../outside.txt\n${sha256File(path.join(newTree, "VERSION"))}  VERSION\n`;
	ok = false;
	try { verifySums({ sumsText: outsideSums, zipName: "zcode-accounts-1.4.2.zip", dir: newTree }); } catch { ok = true; }
	check("verifySums: an entry pointing outside the package is refused", ok);
	const missingSums = `${"d".repeat(64)}  hub/gone.mjs\n`;
	ok = false;
	try { verifySums({ sumsText: missingSums, zipName: "zcode-accounts-1.4.2.zip", dir: newTree }); } catch { ok = true; }
	check("verifySums: a listed file missing from the package is a mismatch", ok);
	const artifactSums = `${"e".repeat(64)}  ZCode-Accounts-Setup-1.6.0.exe\n${sha256File(path.join(newTree, "VERSION"))}  VERSION\n`;
	ok = false;
	try { verifySums({ sumsText: artifactSums, zipName: "zcode-accounts-1.4.2.zip", dir: newTree, skipNames: ["ZCode-Accounts-Setup-1.6.0.exe"] }); ok = true; } catch {}
	check("verifySums: entries naming other release artifacts are skipped (they live beside the zip, not inside it)", ok);
	ok = false;
	try { verifySums({ sumsText: artifactSums, zipName: "zcode-accounts-1.4.2.zip", dir: newTree }); } catch { ok = true; }
	check("verifySums: without skipNames the artifact entries are still enforced", ok);

	/* ---------- download & prepare ---------- */
	const updatesDir = path.join(tmp, "updates");
	const prepared = await downloadAndPrepare({ downloadUrl: `${base}/redirect`, version: "1.5.0", updatesDir }); // redirect + wrapped zip, no sums
	check("downloadAndPrepare: follows redirects and unwraps a one-folder zip", existsSync(path.join(prepared.appDir, "hub", "accounts-app.mjs")) && readFileSync(path.join(prepared.appDir, "VERSION"), "utf8").trim() === "1.5.0");
	check("downloadAndPrepare: a .git inside the package is dropped", !existsSync(path.join(prepared.appDir, ".git")));
	const preparedSums = await downloadAndPrepare({ downloadUrl: `${base}/asset/zcode-accounts-1.4.2.zip`, sumsUrl: `${base}/asset/SHA256SUMS.txt`, version: "1.4.2", updatesDir }); // flat zip, verified
	check("downloadAndPrepare: checksums verified and the new code is staged", readFileSync(path.join(preparedSums.appDir, "hub", "accounts-app.mjs"), "utf8") === 'console.log("app 1.4.2");\n' && existsSync(path.join(preparedSums.appDir, "hub", "extra-new.mjs")));
	let threw = false;
	try { await downloadAndPrepare({ downloadUrl: `${base}/broken`, sumsUrl: `${base}/asset/SHA256SUMS.txt`, version: "9.9.9", updatesDir }); } catch { threw = true; }
	check("downloadAndPrepare: a wrong checksum stops the install", threw);
	check("downloadAndPrepare: failed staging is cleaned up", !existsSync(path.join(updatesDir, "staging-9.9.9")));
	const preparedReal = await downloadAndPrepare({ downloadUrl: `${base}/asset/zcode-accounts-1.6.0.zip`, sumsUrl: `${base}/asset/SHA256SUMS-real.txt`, version: "1.6.0", updatesDir, skipNames: ["zcode-accounts-1.6.0.zip", "ZCode-Accounts-1.6.0-macOS.tar.gz", "ZCode-Accounts-Setup-1.6.0.exe"] });
	check("downloadAndPrepare: the real release shape (sums over the artifacts) stages cleanly", readFileSync(path.join(preparedReal.appDir, "VERSION"), "utf8").trim() === "1.6.0");

	/* ---------- apply: the safe swap ---------- */
	const applied = applyUpdate({ stagingRoot: preparedSums.stagingRoot, appDir: preparedSums.appDir, appRoot: appTree, updatesDir, oldVersion: "1.0.0", newVersion: "1.4.2" });
	check("applyUpdate: the new tree is in place", readFileSync(path.join(appTree, "hub", "accounts-app.mjs"), "utf8") === 'console.log("app 1.4.2");\n' && readFileSync(path.join(appTree, "VERSION"), "utf8").trim() === "1.4.2" && existsSync(path.join(appTree, "hub", "extra-new.mjs")));
	check("applyUpdate: .git was carried over into the fresh tree", readFileSync(path.join(appTree, ".git", "HEAD"), "utf8") === "ref: refs/heads/main\n");
	check("applyUpdate: the old tree is kept as backup-<oldver>", existsSync(path.join(updatesDir, "backup-1.0.0")) && readFileSync(path.join(updatesDir, "backup-1.0.0", "VERSION"), "utf8").trim() === "1.0.0");
	check("applyUpdate: staging is deleted after the swap", !existsSync(preparedSums.stagingRoot));
	const badStaging = path.join(updatesDir, "staging-bad");
	mkdirSync(path.join(badStaging, "app"), { recursive: true });
	threw = false;
	try { applyUpdate({ stagingRoot: badStaging, appDir: path.join(badStaging, "app"), appRoot: appTree, updatesDir, oldVersion: "1.4.2" }); } catch { threw = true; }
	check("applyUpdate: an incomplete package is refused without touching the app", threw && readFileSync(path.join(appTree, "VERSION"), "utf8").trim() === "1.4.2");

	/* ---------- the deferred swap (Windows holds a directory of a process whose cwd is inside it) ---------- */
	const prepared15 = await downloadAndPrepare({ downloadUrl: `${base}/asset-15`, version: "1.5.0", updatesDir });
	if (process.platform === "win32") {
		lockProc = spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 1e6)'], { cwd: prepared15.appDir, stdio: ["ignore", "pipe", "ignore"] });
		lockProc.unref(); // killed below; never keep the test process alive through it
		await new Promise((resolve, reject) => { lockProc.stdout.once("data", resolve); lockProc.on("error", reject); });
		const deferred = applyUpdate({ stagingRoot: prepared15.stagingRoot, appDir: prepared15.appDir, appRoot: appTree, updatesDir, oldVersion: "1.4.2", newVersion: "1.5.0" });
		check("applyUpdate: a held-open directory defers the swap, app intact", deferred.pending === true && readFileSync(path.join(appTree, "VERSION"), "utf8").trim() === "1.4.2" && existsSync(path.join(updatesDir, "pending.json")));
		lockProc.kill();
		lockProc = null;
		let consumed = { applied: false };
		for (let i = 0; i < 20 && !consumed.applied; i++) {
			await pause(150); // the locking process takes a moment to let go of the directory
			consumed = consumePendingUpdate({ appRoot: appTree, updatesDir, currentVersion: "1.4.2" });
		}
		check("consumePendingUpdate: the next start finishes the deferred swap", consumed.applied === true && readFileSync(path.join(appTree, "VERSION"), "utf8").trim() === "1.5.0");
		check("consumePendingUpdate: pending record and staging are cleaned up", !existsSync(path.join(updatesDir, "pending.json")) && !existsSync(prepared15.stagingRoot));
	} else {
		// POSIX renames around open directories, so the boot path alone is exercised here.
		writeFileSync(path.join(updatesDir, "pending.json"), JSON.stringify({ version: "1.5.0", stagingRoot: prepared15.stagingRoot, appDir: prepared15.appDir }) + "\n");
		const consumed = consumePendingUpdate({ appRoot: appTree, updatesDir, currentVersion: "1.4.2" });
		check("consumePendingUpdate: the next start finishes the deferred swap", consumed.applied === true && readFileSync(path.join(appTree, "VERSION"), "utf8").trim() === "1.5.0");
		check("consumePendingUpdate: pending record and staging are cleaned up", !existsSync(path.join(updatesDir, "pending.json")) && !existsSync(prepared15.stagingRoot));
	}
	writeFileSync(path.join(updatesDir, "pending.json"), JSON.stringify({ version: "1.0.0", stagingRoot: "x", appDir: "y" }) + "\n");
	const stale = consumePendingUpdate({ appRoot: appTree, updatesDir, currentVersion: "1.5.0" });
	check("consumePendingUpdate: a record for an installed version is stale and dropped", stale.applied === false && stale.stale === true && !existsSync(path.join(updatesDir, "pending.json")));

	/* ---------- the one-click flow the server exposes ---------- */
	const appTree2 = path.join(tmp, "installed-app-2");
	makeAppTree(appTree2, "1.0.0");
	const updatesDir2 = path.join(tmp, "updates-2");
	await checkUpdate({ apiUrl: `${base}/release.json`, currentVersion: "1.0.0" });
	const kicked = installUpdate({ updatesDir: updatesDir2, appRoot: appTree2, oldVersion: "1.0.0" });
	check("installUpdate: kicks off at once, in the downloading state", kicked.state === "downloading");
	check("installUpdate: refuses a second concurrent install", !!installUpdate({ updatesDir: updatesDir2, appRoot: appTree2, oldVersion: "1.0.0" }).error);
	let final = null;
	for (let i = 0; i < 200 && !final; i++) {
		await pause(100);
		const s = updateStatus();
		if (s.state === "ready-restart" || s.state === "error") final = s;
	}
	check("installUpdate: downloads, verifies, swaps and asks for a restart", final?.state === "ready-restart" && final.latestVersion === "1.4.2", JSON.stringify(final));
	check("installUpdate: the app tree now runs the new code", readFileSync(path.join(appTree2, "hub", "accounts-app.mjs"), "utf8") === 'console.log("app 1.4.2");\n' && readFileSync(path.join(appTree2, "VERSION"), "utf8").trim() === "1.4.2");
	check("installUpdate: staging cleaned up, backup kept", !existsSync(path.join(updatesDir2, "staging-1.4.2")) && existsSync(path.join(updatesDir2, "backup-1.0.0")));

	/* ---------- the one-click flow against the real release shape (the v0.1.0 -> v0.1.1 failure) ---------- */
	const appTree3 = path.join(tmp, "installed-app-3");
	makeAppTree(appTree3, "1.0.0");
	const updatesDir3 = path.join(tmp, "updates-3");
	await checkUpdate({ apiUrl: `${base}/release-real.json`, currentVersion: "1.0.0" });
	installUpdate({ updatesDir: updatesDir3, appRoot: appTree3, oldVersion: "1.0.0" });
	let finalReal = null;
	for (let i = 0; i < 200 && !finalReal; i++) {
		await pause(100);
		const s = updateStatus();
		if (s.state === "ready-restart" || s.state === "error") finalReal = s;
	}
	check("installUpdate: the real release shape installs end to end", finalReal?.state === "ready-restart" && finalReal.latestVersion === "1.6.0", JSON.stringify(finalReal));
	check("installUpdate: the real-shape update swapped the app tree", readFileSync(path.join(appTree3, "VERSION"), "utf8").trim() === "1.6.0");
} finally {
	if (lockProc) { try { lockProc.kill(); } catch {} }
	try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} updater checks passed.`);
process.exitCode = failures.length ? 1 : 0;
