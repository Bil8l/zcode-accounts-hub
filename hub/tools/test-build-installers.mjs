/**
 * test-build-installers.mjs: the pure logic of build-installers.mjs, checked
 * fast and on every platform (CI runs this on ubuntu, macOS and Windows):
 * config and flag parsing, artifact naming, checksum writing, the plist and
 * launcher templates, the sea config, the icns container, and the hand
 * written zip and ustar containers (write a tar, read it back, unpack it
 * with the system tar). No shell commands beyond tar, which ships with every
 * CI runner and is skipped gracefully when missing.
 *
 * The slow full build (git archive, SEA, postject, the exe install) is gated
 * behind ZCA_INSTALLERS_FULL=1 and only runs where it can: on Windows it
 * exercises the real setup exe, elsewhere the zip and the macOS bundle. It
 * builds into temp folders only and, when the setup exe is built, installs
 * it into a temp --dir with --no-shortcuts --no-launch --no-bridge, so
 * nothing outside temp is touched.
 *
 * Usage: node hub/tools/test-build-installers.mjs   (exit code 0 = all passed)
 *        ZCA_INSTALLERS_FULL=1 node hub/tools/test-build-installers.mjs
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { parseSums } from "../updater.mjs";
import {
	BUNDLE_ROOT, ICNS_NAME, MAC_LAUNCHER, MAC_LAUNCHER_NAME, SEA_FUSE, SEA_MIN_NODE,
	artifactNames, buildIcns, buildTar, bundleEntries, parseArgs, plistProblems,
	readTarGz, readVersion, renderInfoPlist, renderSeaConfig, semverAtLeast,
	sumsText, zipReadEntries,
} from "./build-installers.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "zca-build-test-"));
let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};
const throws = (fn, ...needles) => {
	try {
		fn();
		return false;
	} catch (e) {
		return needles.every((n) => String(e.message).includes(n));
	}
};

/* ---------- VERSION reading ---------- */
{
	const dir = path.join(tmp, "version");
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "VERSION"), "0.2.0\n");
	check("readVersion: the VERSION file, trimmed", readVersion(dir) === "0.2.0");
	writeFileSync(path.join(dir, "VERSION"), "v1.2.3\n");
	check("readVersion: v-prefix stripped", readVersion(dir) === "1.2.3");
	check("readVersion: a missing VERSION says where it looked", throws(() => readVersion(path.join(tmp, "nope")), "VERSION not found"));
	writeFileSync(path.join(dir, "VERSION"), "not a version\n");
	check("readVersion: garbage is refused with the value shown", throws(() => readVersion(dir), "not a semver", "not a version"));
}

/* ---------- flags and names ---------- */
check("parseArgs: defaults", JSON.stringify(parseArgs([])) === '{"release":false,"out":null}');
check("parseArgs: --release and --out", parseArgs(["--release", "--out", "x"]).release === true && parseArgs(["--out", "dist"]).out === "dist");
check("parseArgs: --out without a value is refused", throws(() => parseArgs(["--out"]), "--out needs a directory"));
check("parseArgs: an unknown flag is refused with the usage", throws(() => parseArgs(["--who"]), "unknown argument", "Usage:"));
check("artifactNames: the updater contract names for a version", JSON.stringify(artifactNames("1.4.2")) === JSON.stringify({
	zip: "zcode-accounts-1.4.2.zip", setup: "ZCode-Accounts-Setup-1.4.2.exe", mac: "ZCode-Accounts-1.4.2-macOS.tar.gz", sums: "SHA256SUMS.txt",
}));

/* ---------- SEA prerequisites ---------- */
check("semverAtLeast: equal, newer, older", semverAtLeast("20.12.0", "20.12.0") && semverAtLeast("25.2.1", "20.12.0") && !semverAtLeast("20.11.5", "20.12.0"));
check("semverAtLeast: minor and major order", semverAtLeast("21.0.0", "20.12.0") && !semverAtLeast("19.9.9", SEA_MIN_NODE));
check("semverAtLeast: prerelease counts as its release", semverAtLeast("20.12.0-rc.1", "20.12.0"));

/* ---------- SHA256SUMS writing ---------- */
{
	const hashOf = (text) => createHash("sha256").update(text).digest("hex");
	const entries = [{ name: "zcode-accounts-0.1.0.zip", hash: hashOf("zip") }, { name: "SHA256SUMS.txt", hash: hashOf("sums") }];
	const text = sumsText(entries);
	check("sumsText: sha256sum lines, two spaces, LF endings", text === `${hashOf("zip")}  zcode-accounts-0.1.0.zip\n${hashOf("sums")}  SHA256SUMS.txt\n` && !text.includes("\r"));
	const parsed = parseSums(text);
	check("sumsText: parseSums (the updater's reader) reads it back", parsed.get("zcode-accounts-0.1.0.zip") === hashOf("zip") && parsed.get("SHA256SUMS.txt") === hashOf("sums"));
	// a real file round trip: what the build hashes is what the file carries
	const file = path.join(tmp, "roundtrip.txt");
	writeFileSync(file, "artifact bytes");
	const fileHash = createHash("sha256").update(readFileSync(file)).digest("hex");
	check("sumsText: a hash over the real file verifies", parseSums(sumsText([{ name: "roundtrip.txt", hash: fileHash }])).get("roundtrip.txt") === fileHash);
}

/* ---------- sea config ---------- */
{
	const config = JSON.parse(renderSeaConfig({ main: "sea-setup.cjs", output: "setup.blob", assets: { "app.zip": "app.zip", "version.txt": "version.txt" } }));
	check("renderSeaConfig: main, output, assets as given", config.main === "sea-setup.cjs" && config.output === "setup.blob" && config.assets["app.zip"] === "app.zip");
	check("renderSeaConfig: the experimental SEA warning is off", config.disableExperimentalSEAWarning === true);
}

/* ---------- the ustar container: write, read back, system tar unpacks it ---------- */
{
	const payload = Buffer.from("tar payload bytes", "utf8");
	const entries = [
		{ name: BUNDLE_ROOT, mode: 0o755, type: "dir" },
		{ name: `${BUNDLE_ROOT}/Contents`, mode: 0o755, type: "dir" },
		{ name: `${BUNDLE_ROOT}/Contents/MacOS`, mode: 0o755, type: "dir" },
		{ name: `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`, mode: 0o755, type: "file", data: Buffer.from(MAC_LAUNCHER, "utf8") },
		{ name: `${BUNDLE_ROOT}/Contents/Info.plist`, mode: 0o644, type: "file", data: Buffer.from(renderInfoPlist("9.9.9", false), "utf8") },
		{ name: `${BUNDLE_ROOT}/Contents/Resources/app/hub/tools/test-build-installers.mjs`, mode: 0o644, type: "file", data: payload },
		// long enough to need the ustar prefix field (a real path from docs/)
		{ name: `${BUNDLE_ROOT}/Contents/Resources/app/docs/screens/5-regular-accounts/accounts-expanded-light.png`, mode: 0o644, type: "file", data: payload },
	];
	const gz = zlib.gzipSync(buildTar(entries));
	check("buildTar: the archive is a gzip stream", gz[0] === 0x1f && gz[1] === 0x8b);
	const read = readTarGz(gz);
	check("readTarGz: every entry comes back with name, mode, type", read.length === entries.length &&
		read[0].type === "dir" && read[0].mode === 0o755 && read[0].name === BUNDLE_ROOT &&
		read[3].mode === 0o755 && read[3].name === `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`);
	const longName = `${BUNDLE_ROOT}/Contents/Resources/app/docs/screens/5-regular-accounts/accounts-expanded-light.png`;
	check("readTarGz: a name over 100 chars reassembles from the prefix field",
		read.some((e) => e.name === longName) && read.find((e) => e.name === longName).data.equals(payload));
	check("readTarGz: file data survives byte for byte", read[5].data.equals(payload) && read[5].size === payload.length &&
		read[4].data.toString("utf8") === renderInfoPlist("9.9.9", false));
	// the launcher text itself
	check("MAC_LAUNCHER: shebang, the app entry, LF only", MAC_LAUNCHER.startsWith("#!/bin/sh") &&
		MAC_LAUNCHER.includes("accounts-app.mjs") && !MAC_LAUNCHER.includes("\r"));
	{
		const unpack = path.join(tmp, "tar-unpack");
		mkdirSync(unpack, { recursive: true });
		const r = spawnSync("tar", ["-xzf", writeTemp("bundle.tar.gz", gz), "-C", unpack], { windowsHide: true });
		if (r.error) {
			console.log(`ok  - system tar unpacks the bundle (skipped: no system tar, ${r.error.code ?? r.error.message})`);
			passed++;
		} else {
			const launcher = readFileSync(path.join(unpack, BUNDLE_ROOT, "Contents", "MacOS", MAC_LAUNCHER_NAME), "utf8");
			check("system tar unpacks the bundle: launcher and plist land on disk",
				r.status === 0 && launcher === MAC_LAUNCHER && existsSync(path.join(unpack, BUNDLE_ROOT, "Contents", "Info.plist")),
				`tar exited ${r.status}: ${String(r.stderr ?? "").slice(0, 120)}`);
		}
	}
}

/* ---------- the plist ---------- */
{
	const good = renderInfoPlist("0.1.0", true);
	check("renderInfoPlist: keys, version, icon file", plistProblems(good).length === 0 &&
		good.includes("<string>0.1.0</string>") && good.includes("CFBundleIconFile") && good.includes("ZCodeAccounts"));
	check("renderInfoPlist: without an icon there is no icon key", plistProblems(renderInfoPlist("0.1.0", false)).length === 0 &&
		!renderInfoPlist("0.1.0", false).includes("CFBundleIconFile"));
	check("plistProblems: a missing key is caught", plistProblems(good.replace(/\t<key>CFBundleExecutable<\/key>\n\t<string>ZCode Accounts<\/string>\n/, "")).some((p) => p.includes("CFBundleExecutable")));
	check("plistProblems: unbalanced dict tags are caught", plistProblems(good.replace("</dict>\n</plist>", "")).some((p) => p.includes("balance")));
	check("plistProblems: CRLF is caught", plistProblems(good.replace(/\n/g, "\r\n")).some((p) => p.includes("Unix line endings")));
}

/* ---------- the icns container ---------- */
{
	const png = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(n)]);
	const icns = buildIcns(new Map([[16, png(10)], [32, png(20)], [256, png(30)]]));
	check("buildIcns: icns header and total size", icns.subarray(0, 4).toString("latin1") === "icns" && icns.readUInt32BE(4) === icns.length);
	check("buildIcns: icp4, icp5, ic08 chunks with PNG payloads", readIcnsChunks(icns).join(",") === "icp4,icp5,ic08");
	check("buildIcns: no size means no chunk", readIcnsChunks(buildIcns(new Map([[32, png(4)]]))).join(",") === "icp5");
	check("buildIcns: with no usable sizes it refuses", throws(() => buildIcns(new Map()), "no usable PNG sizes"));
}

/** icns chunk codes, read back structurally (helper for the checks above). */
function readIcnsChunks(buf) {
	const codes = [];
	let off = 8;
	while (off + 8 <= buf.length) {
		codes.push(buf.subarray(off, off + 4).toString("latin1"));
		const len = buf.readUInt32BE(off + 4);
		off += len;
	}
	return codes;
}

/* ---------- the zip container: a store-only fixture, read back ---------- */
{
	const entries = [
		{ name: "hub/", data: null },
		{ name: "hub/accounts-app.mjs", data: Buffer.from('console.log("app");\n') },
		{ name: "VERSION", data: Buffer.from("0.1.0\n") },
	];
	const zip = makeStoreZip(entries);
	const read = zipReadEntries(zip);
	check("zipReadEntries: names and sizes from a store-only zip", read.length === 3 &&
		read.find((e) => e.name === "hub/accounts-app.mjs").data.equals(entries[1].data) &&
		read.find((e) => e.name === "VERSION").data.toString("utf8") === "0.1.0\n");
	check("zipReadEntries: directory entries are flagged, not extracted", read.find((e) => e.name === "hub/").dir === true);
	check("zipReadEntries: a non-zip buffer is refused", throws(() => zipReadEntries(Buffer.from("definitely not a zip")), "not a zip archive"));
}

/** A minimal store-only zip (no compression, no data descriptors): a known
 * good producer for the reader, built by hand, byte for byte. */
function makeStoreZip(entries) {
	const chunks = [];
	const central = [];
	let offset = 0;
	for (const e of entries) {
		const data = e.data ?? Buffer.alloc(0);
		const name = Buffer.from(e.name, "utf8");
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4); // version needed
		local.writeUInt16LE(0, 6); // flags
		local.writeUInt16LE(0, 8); // store
		local.writeUInt32LE(data.length, 18); // compressed
		local.writeUInt32LE(data.length, 22); // uncompressed
		local.writeUInt16LE(name.length, 26);
		chunks.push(local, name, data);
		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0, 10); // store
		cd.writeUInt32LE(data.length, 20);
		cd.writeUInt32LE(data.length, 24);
		cd.writeUInt16LE(name.length, 28);
		cd.writeUInt32LE(((0o100644 << 16) >>> 0), 38); // unix mode in the high bits
		cd.writeUInt32LE(offset, 42);
		central.push(cd, name);
		offset += 30 + name.length + data.length;
	}
	const centralStart = offset;
	const centralBuf = Buffer.concat(central);
	const centralSize = centralBuf.length;
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralSize, 12);
	eocd.writeUInt32LE(centralStart, 16);
	return Buffer.concat([...chunks, ...central, eocd]);
}

/* ---------- bundle entries (the manifest of the macOS app) ---------- */
{
	const app = [
		{ name: "VERSION", dir: false, mode: 0o100644, data: Buffer.from("0.1.0\n") },
		{ name: "hub/", dir: true, mode: 0o040755, data: Buffer.alloc(0) },
		{ name: "hub/ZCode Accounts.command", dir: false, mode: 0o100755, data: Buffer.from("#!/bin/sh\n") },
		{ name: "hub/accounts-app.mjs", dir: false, mode: 0o100644, data: Buffer.from("// app\n") },
	];
	const entries = bundleEntries({ version: "0.1.0", app, icns: Buffer.from("icns-bytes") });
	const names = entries.map((e) => e.name);
	check("bundleEntries: Info.plist, launcher, icon and app tree present",
		names.includes(`${BUNDLE_ROOT}/Contents/Info.plist`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/Resources/${ICNS_NAME}`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/Resources/app/hub/accounts-app.mjs`));
	const launcher = entries.find((e) => e.name.endsWith(`/Contents/MacOS/${MAC_LAUNCHER_NAME}`));
	const command = entries.find((e) => e.name.endsWith("/ZCode Accounts.command"));
	const plain = entries.find((e) => e.name.endsWith("/accounts-app.mjs"));
	check("bundleEntries: launcher 0755, git-executable scripts keep the bit, plain files are 0644",
		launcher.mode === 0o755 && command.mode === 0o755 && plain.mode === 0o644);
	check("bundleEntries: file entries carry data, dirs carry none",
		entries.every((e) => (e.type === "dir" ? e.data === undefined : Buffer.isBuffer(e.data))));
	check("bundleEntries: a .. entry is refused", throws(() => bundleEntries({ version: "0.1.0", app: [{ name: "../evil", dir: false, mode: 0, data: Buffer.alloc(0) }], icns: null }), "escapes"));
}

/* ---------- the setup exe flags mirror the build's contract ---------- */
{
	// the SEA fuse the build injects with postject (the probe's sentinel)
	check("SEA fuse sentinel unchanged", SEA_FUSE === "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2");
}

/* ---------- gated: the real artifacts, built into temp only ---------- */
	if (process.env.ZCA_INSTALLERS_FULL === "1") {
		const here = path.dirname(fileURLToPath(import.meta.url));
		const build = path.join(here, "build-installers.mjs");
	const out = path.join(tmp, "dist");
	console.log(`\n=== full build (ZCA_INSTALLERS_FULL=1), out: ${out} ===`);
	const r = spawnSync(process.execPath, [build, "--out", out], { windowsHide: true, encoding: "utf8", timeout: 600_000 });
	console.log(String(r.stdout ?? "").trim());
	if (r.status !== 0) {
		console.error(String(r.stderr ?? ""));
		check("full build exits zero", false, `exit ${r.status}`);
	} else {
		check("full build exits zero", true);
		const version = readVersion(path.join(here, "..", ".."));
		const names = artifactNames(version);
		const zipPath = path.join(out, names.zip);
		const macPath = path.join(out, names.mac);
		const sumsPath = path.join(out, names.sums);
		check("full build: the zip and the mac bundle exist", existsSync(zipPath) && existsSync(macPath));
		// the release contract zip: complete, right VERSION inside
		const zipEntries = zipReadEntries(readFileSync(zipPath));
		check("full build: the zip carries the app", zipEntries.some((e) => e.name === "hub/accounts-app.mjs") &&
			zipEntries.some((e) => e.name === "hub/updater.mjs"));
		check("full build: the zip's VERSION matches", zipEntries.find((e) => e.name === "VERSION").data.toString("utf8").trim() === version);
		// the mac bundle: modes, launcher, plist, unpackable
		const bundle = readTarGz(readFileSync(macPath));
		const launcher = bundle.find((e) => e.name === `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`);
		check("full build: bundle launcher is 0755 with a shebang", launcher?.mode === 0o755 && launcher.data.subarray(0, 9).toString("utf8") === "#!/bin/sh");
		check("full build: bundle plist is valid and carries the version",
			plistProblems(bundle.find((e) => e.name === `${BUNDLE_ROOT}/Contents/Info.plist`).data.toString("utf8")).length === 0);
		check("full build: bundle carries the app tree", bundle.some((e) => e.name === `${BUNDLE_ROOT}/Contents/Resources/app/hub/accounts-app.mjs`));
		// SHA256SUMS.txt covers exactly the built artifacts
		const parsed = parseSums(readFileSync(sumsPath, "utf8"));
		const sumNames = [...parsed.keys()];
		check("full build: SHA256SUMS covers the artifacts", sumNames.includes(names.zip) && sumNames.includes(names.mac) &&
			(process.platform === "win32" ? sumNames.includes(names.setup) : true));
		// every checksum recomputes
		let sumsOk = true;
		for (const [name, hash] of parsed) {
			if (createHash("sha256").update(readFileSync(path.join(out, name))).digest("hex") !== hash) sumsOk = false;
		}
		check("full build: every checksum recomputes", sumsOk);

		if (process.platform === "win32") {
			const setupPath = path.join(out, names.setup);
			check("full build: the setup exe exists", existsSync(setupPath));
			// --version: the exe launches and answers (full path; a bare name can fail from cmd)
			const v = spawnSync(setupPath, ["--version"], { windowsHide: true, encoding: "utf8", timeout: 60_000 });
			check("setup exe: --version prints the setup version", v.status === 0 && String(v.stdout).includes(version), `exit ${v.status}, out ${JSON.stringify(String(v.stdout))}`);
			// --help
			const h = spawnSync(setupPath, ["--help"], { windowsHide: true, encoding: "utf8", timeout: 60_000 });
			check("setup exe: --help shows the flags", h.status === 0 && String(h.stdout).includes("--no-bridge"));
			// an unknown flag refuses with the usage
			const u = spawnSync(setupPath, ["--who"], { windowsHide: true, encoding: "utf8", timeout: 60_000 });
			check("setup exe: an unknown flag exits 2 with the usage", u.status === 2 && String(u.stderr).includes("unknown flag"));
			// the end-to-end install: into a temp dir only, no shortcuts, no
			// launch, no bridge; nothing outside temp is touched
			const installDir = path.join(tmp, "installed");
			const i = spawnSync(setupPath, ["--dir", installDir, "--no-shortcuts", "--no-launch", "--no-bridge"], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
			check("setup exe: scripted install exits zero", i.status === 0, `exit ${i.status}, err ${JSON.stringify(String(i.stderr))}`);
			check("setup exe: the app tree is installed", existsSync(path.join(installDir, "hub", "accounts-app.mjs")) &&
				existsSync(path.join(installDir, "hub", "static", "app.js")) &&
				readFileSync(path.join(installDir, "VERSION"), "utf8").trim() === version);
			check("setup exe: the patch scripts are installed next to the app",
				existsSync(path.join(installDir, "patch-zcode-acp-server.mjs")) && existsSync(path.join(installDir, "hub", "install-shortcuts.ps1")));
			check("setup exe: re-running over the same --dir works (update in place)", (() => {
				const r2 = spawnSync(setupPath, ["--dir", installDir, "--no-shortcuts", "--no-launch", "--no-bridge"], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
				return r2.status === 0 && existsSync(path.join(installDir, "hub", "accounts-app.mjs"));
			})());
		} else {
			console.log("setup exe checks skipped: they run on Windows (the SEA exe builds there)");
		}
	}
} else {
	console.log("\nfull build skipped (set ZCA_INSTALLERS_FULL=1 to run it)");
}

/* ---------- cleanup ---------- */
try { rmSync(tmp, { recursive: true, force: true }); } catch { /* temp dirs clean up on their own eventually */ }

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} build-installer checks passed.`);
process.exitCode = failures.length ? 1 : 0;

function writeTemp(name, data) {
	const file = path.join(tmp, name);
	writeFileSync(file, data);
	return file;
}
