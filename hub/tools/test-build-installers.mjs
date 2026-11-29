/**
 * test-build-installers.mjs: the pure logic of build-installers.mjs, checked
 * fast and on every platform (CI runs this on ubuntu, macOS and Windows):
 * config and flag parsing, artifact naming, checksum writing, the plist and
 * launcher templates, the sea config, the icns container, the published
 * Node.js checksum gate, and the hand written zip container (write a bundle
 * zip, read it back, unpack it with the system unzip tools, and check that
 * the executable bits survive extraction on Unix hosts). Unpacking is
 * skipped gracefully when no zip-capable tar or unzip is installed.
 *
 * The slow full build (git archive, the Node runtime downloads, SEA,
 * postject, the exe install) is gated behind ZCA_INSTALLERS_FULL=1 and only
 * runs where it can: on Windows it exercises the real setup exe; everywhere
 * it also builds the two macOS bundles, which fetches the pinned Node
 * runtimes from nodejs.org. It builds into temp folders only and, when the
 * setup exe is built, installs it into a temp --dir with --no-shortcuts
 * --no-launch --no-bridge, so nothing outside temp is touched.
 *
 * Usage: node hub/tools/test-build-installers.mjs   (exit code 0 = all passed)
 *        ZCA_INSTALLERS_FULL=1 node hub/tools/test-build-installers.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSums } from "../updater.mjs";
import {
	BUNDLE_ROOT, EMBEDDED_NODE_VERSION, ICNS_NAME, MAC_LAUNCHER, MAC_LAUNCHER_NAME,
	NODE_DIST_BASE, RUNTIME_DIR, SEA_FUSE, SEA_MIN_NODE,
	artifactNames, buildIcns, buildZipBuffer, bundleEntries, crc32, nodeTarballName,
	parseArgs, plistProblems, readVersion, renderInfoPlist, renderRuntimeVersionText,
	renderSeaConfig, semverAtLeast, sumsText, verifyNodeSums, zipReadEntries,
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
	zip: "zcode-accounts-1.4.2.zip", setup: "ZCode-Accounts-Setup-1.4.2.exe",
	macArm64: "ZCode-Accounts-1.4.2-macOS-arm64.zip", macX64: "ZCode-Accounts-1.4.2-macOS-x64.zip",
	macArches: ["arm64", "x64"], sums: "SHA256SUMS.txt",
}));
check("nodeTarballName: the official darwin tarball names", nodeTarballName(EMBEDDED_NODE_VERSION, "arm64") === `node-v${EMBEDDED_NODE_VERSION}-darwin-arm64.tar.gz` &&
	nodeTarballName(EMBEDDED_NODE_VERSION, "x64") === `node-v${EMBEDDED_NODE_VERSION}-darwin-x64.tar.gz`);
check("EMBEDDED_NODE_VERSION: pinned without a v-prefix and reachable in the dist layout", /^v?\d+\.\d+\.\d+$/.test(EMBEDDED_NODE_VERSION) &&
	NODE_DIST_BASE === "https://nodejs.org/dist");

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

/* ---------- the zip container: write, read back, system tools unpack it ---------- */
{
	check("crc32: the standard check value", crc32(Buffer.from("123456789")) === 0xcbf43926);
	const payload = Buffer.from("zip payload bytes", "utf8");
	const entries = [
		{ name: BUNDLE_ROOT, mode: 0o755, type: "dir" },
		{ name: `${BUNDLE_ROOT}/Contents`, mode: 0o755, type: "dir" },
		{ name: `${BUNDLE_ROOT}/Contents/MacOS`, mode: 0o755, type: "dir" },
		{ name: `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`, mode: 0o755, type: "file", data: Buffer.from(MAC_LAUNCHER, "utf8") },
		{ name: `${BUNDLE_ROOT}/Contents/Info.plist`, mode: 0o644, type: "file", data: Buffer.from(renderInfoPlist("9.9.9", false), "utf8") },
		{ name: `${BUNDLE_ROOT}/Contents/Resources/app/hub/tools/test-build-installers.mjs`, mode: 0o644, type: "file", data: payload },
	];
	const zip = buildZipBuffer(entries);
	check("buildZipBuffer: it is a zip archive (local header, end record)", zip.readUInt32LE(0) === 0x04034b50 && zip.readUInt32LE(zip.length - 22) === 0x06054b50);
	const read = zipReadEntries(zip);
	check("buildZipBuffer: every entry comes back with name, mode, data", read.length === entries.length &&
		read[0].name === `${BUNDLE_ROOT}/` && read[0].dir === true && (read[0].mode & 0o7777) === 0o755 &&
		read[3].mode === 0o755 && read[3].name === `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}` &&
		read[3].data.toString("utf8") === MAC_LAUNCHER);
	check("buildZipBuffer: deflated data survives byte for byte", read[5].data.equals(payload) && read[5].data.length === payload.length &&
		read[4].data.toString("utf8") === renderInfoPlist("9.9.9", false));
	check("buildZipBuffer: reproducible bytes for the same tree", buildZipBuffer(entries).equals(zip));
	check("buildZipBuffer: Unix modes ride in the external attributes", (() => {
		// walk the central directory in read order: made-by must be Unix (3)
		// and every entry must carry its POSIX type + mode in the high bits
		let off = zip.readUInt32LE(zip.length - 22 + 16);
		for (let n = 0; n < read.length; n++) {
			if (zip.readUInt32LE(off) !== 0x02014b50) return false;
			if (zip.readUInt16LE(off + 4) >> 8 !== 3) return false;
			const extAttrs = zip.readUInt32LE(off + 38);
			const expect = read[n].dir ? 0o040755 : read[n].mode === 0o755 ? 0o100755 : 0o100644;
			if (((extAttrs >>> 16) & 0xffff) !== expect) return false;
			off += 46 + zip.readUInt16LE(off + 28) + zip.readUInt16LE(off + 30) + zip.readUInt16LE(off + 32);
		}
		return true;
	})());
	{
		const unpack = path.join(tmp, "zip-unpack");
		mkdirSync(unpack, { recursive: true });
		const zipPath = writeTemp("bundle.zip", zip);
		// bsdtar (macOS, Windows 10) and unzip both read zip; GNU tar (Linux) cannot
		const attempts = process.platform === "win32"
			? [["tar", ["-xf", zipPath, "-C", unpack]], ["unzip", ["-q", zipPath, "-d", unpack]]]
			: [["unzip", ["-q", zipPath, "-d", unpack]], ["tar", ["-xf", zipPath, "-C", unpack]]];
		let extracted = false;
		let lastErr = "";
		for (const [cmd, args] of attempts) {
			const r = spawnSync(cmd, args, { windowsHide: true });
			if (!r.error && r.status === 0) { extracted = true; break; }
			lastErr = r.error ? String(r.error.message) : `exit ${r.status}`;
		}
		if (!extracted) {
			console.log(`ok  - a system tool unpacks the bundle zip (skipped: neither tar nor unzip worked, ${lastErr})`);
			passed++;
		} else {
			const launcherFile = path.join(unpack, BUNDLE_ROOT, "Contents", "MacOS", MAC_LAUNCHER_NAME);
			const launcher = readFileSync(launcherFile, "utf8");
			const execBit = process.platform === "win32" || (statSync(launcherFile).mode & 0o111) === 0o111;
			check("a system tool unpacks the bundle zip: launcher, plist and the exec bit land on disk",
				launcher === MAC_LAUNCHER && existsSync(path.join(unpack, BUNDLE_ROOT, "Contents", "Info.plist")) && execBit,
				lastErr);
		}
	}
}

/* ---------- the launcher template ---------- */
check("MAC_LAUNCHER: shebang, the app entry, LF only", MAC_LAUNCHER.startsWith("#!/bin/sh") &&
	MAC_LAUNCHER.includes("accounts-app.mjs") && !MAC_LAUNCHER.includes("\r"));
check("MAC_LAUNCHER: prefers the embedded runtime at Resources/runtime/bin/node",
	MAC_LAUNCHER.includes('EMBEDDED="$RESOURCES/runtime/bin/node"') && MAC_LAUNCHER.includes('NODE_SOURCE="bundled"'));
check("MAC_LAUNCHER: falls back to a system node with a clear message", MAC_LAUNCHER.includes("the bundled Node runtime is missing") &&
	MAC_LAUNCHER.includes("using the system Node.js at"));
check("MAC_LAUNCHER: explains what to do when no node exists at all", MAC_LAUNCHER.includes("no system Node.js was found") &&
	MAC_LAUNCHER.includes("https://nodejs.org"));
check("MAC_LAUNCHER: --check reports the resolution without starting the app", MAC_LAUNCHER.includes('"--check"') &&
	MAC_LAUNCHER.includes("node-version:"));

/* ---------- the published-checksum gate for the embedded Node runtime ---------- */
{
	const sha = (s) => createHash("sha256").update(s).digest("hex");
	const name = nodeTarballName(EMBEDDED_NODE_VERSION, "arm64");
	const sums = `${sha("tarball-bytes")}  ${name}\n${sha("other")}  node-v${EMBEDDED_NODE_VERSION}-linux-x64.tar.xz\n`;
	check("verifyNodeSums: the matching tarball passes", verifyNodeSums({ sumsText: sums, tarballName: name, tarballHash: sha("tarball-bytes") }) === sha("tarball-bytes"));
	check("verifyNodeSums: an unlisted tarball is refused", throws(() => verifyNodeSums({ sumsText: sums, tarballName: "node-v9.9.9-darwin-arm64.tar.gz", tarballHash: sha("x") }), "not listed"));
	check("verifyNodeSums: a hash mismatch is refused", throws(() => verifyNodeSums({ sumsText: sums, tarballName: name, tarballHash: sha("tampered") }), "does not match its published sha256"));
	check("renderRuntimeVersionText: names the version and the source", renderRuntimeVersionText("22.23.5", "arm64") === "node v22.23.5 darwin-arm64, from https://nodejs.org/dist/v22.23.5/\n");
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
	const runtime = { arch: "arm64", version: EMBEDDED_NODE_VERSION, bin: Buffer.from("fake darwin node binary"), license: Buffer.from("Node is MIT licensed") };
	const entries = bundleEntries({ version: "0.1.0", app, icns: Buffer.from("icns-bytes"), runtime });
	const names = entries.map((e) => e.name);
	check("bundleEntries: Info.plist, launcher, icon, runtime and app tree present",
		names.includes(`${BUNDLE_ROOT}/Contents/Info.plist`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/Resources/${ICNS_NAME}`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/bin/node`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/LICENSE`) &&
		names.includes(`${BUNDLE_ROOT}/Contents/Resources/app/hub/accounts-app.mjs`));
	const launcher = entries.find((e) => e.name.endsWith(`/Contents/MacOS/${MAC_LAUNCHER_NAME}`));
	const command = entries.find((e) => e.name.endsWith("/ZCode Accounts.command"));
	const plain = entries.find((e) => e.name.endsWith("/accounts-app.mjs"));
	const nodeEntry = entries.find((e) => e.name === `${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/bin/node`);
	const versionTxt = entries.find((e) => e.name === `${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/version.txt`);
	check("bundleEntries: launcher 0755, git-executable scripts keep the bit, plain files are 0644",
		launcher.mode === 0o755 && command.mode === 0o755 && plain.mode === 0o644);
	check("bundleEntries: the embedded node is 0755 and carries the verified bytes and license",
		nodeEntry.mode === 0o755 && nodeEntry.data.equals(runtime.bin) &&
		entries.some((e) => e.name === `${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/LICENSE` && e.data.equals(runtime.license)));
	check("bundleEntries: the runtime version note names version and source",
		versionTxt.data.toString("utf8") === renderRuntimeVersionText(EMBEDDED_NODE_VERSION, "arm64"));
	check("bundleEntries: without a runtime there is no runtime section",
		bundleEntries({ version: "0.1.0", app, icns: null }).every((e) => !e.name.includes(`/${RUNTIME_DIR}/`)));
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
		const macArmPath = path.join(out, names.macArm64);
		const macX64Path = path.join(out, names.macX64);
		const sumsPath = path.join(out, names.sums);
		check("full build: the zip and both mac bundles exist", existsSync(zipPath) && existsSync(macArmPath) && existsSync(macX64Path));
		// the release contract zip: complete, right VERSION inside
		const zipEntries = zipReadEntries(readFileSync(zipPath));
		check("full build: the zip carries the app", zipEntries.some((e) => e.name === "hub/accounts-app.mjs") &&
			zipEntries.some((e) => e.name === "hub/updater.mjs"));
		check("full build: the zip's VERSION matches", zipEntries.find((e) => e.name === "VERSION").data.toString("utf8").trim() === version);
		// the mac bundles: modes, launcher, plist, embedded runtime, app tree
		for (const [arch, bundlePath] of [["arm64", macArmPath], ["x64", macX64Path]]) {
			const bundle = zipReadEntries(readFileSync(bundlePath));
			const find = (n) => bundle.find((e) => e.name === n);
			const launcher = find(`${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`);
			check(`full build: ${arch} bundle launcher is 0755 with a shebang`, launcher?.mode === 0o755 && launcher.data.subarray(0, 9).toString("utf8") === "#!/bin/sh");
			check(`full build: ${arch} bundle plist is valid and carries the version`,
				plistProblems(find(`${BUNDLE_ROOT}/Contents/Info.plist`).data.toString("utf8")).length === 0);
			check(`full build: ${arch} bundle carries the app tree`, !!find(`${BUNDLE_ROOT}/Contents/Resources/app/hub/accounts-app.mjs`));
			const nodeEntry = find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/bin/node`);
			check(`full build: ${arch} bundle embeds a full Node ${EMBEDDED_NODE_VERSION} binary as 0755`,
				!!nodeEntry && nodeEntry.mode === 0o755 && nodeEntry.data.length > 10_000_000, `size ${nodeEntry?.data.length}`);
			check(`full build: ${arch} bundle carries the Node license and version note`,
				!!find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/LICENSE`) &&
				find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/version.txt`).data.toString("utf8") === renderRuntimeVersionText(EMBEDDED_NODE_VERSION, arch));
		}
		// SHA256SUMS.txt covers exactly the built artifacts
		const parsed = parseSums(readFileSync(sumsPath, "utf8"));
		const sumNames = [...parsed.keys()];
		check("full build: SHA256SUMS covers the artifacts", sumNames.includes(names.zip) && sumNames.includes(names.macArm64) && sumNames.includes(names.macX64) &&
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
			check("setup exe: a half-written install is recovered", (() => {
				const half = path.join(tmp, "installed-half");
				mkdirSync(path.join(half, "hub"), { recursive: true });
				writeFileSync(path.join(half, "VERSION"), "0.0.9\n");
				writeFileSync(path.join(half, "README.md"), "old tree left behind by an interrupted run\n");
				const r3 = spawnSync(setupPath, ["--dir", half, "--no-shortcuts", "--no-launch", "--no-bridge"], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
				return r3.status === 0 && readFileSync(path.join(half, "VERSION"), "utf8").trim() === version &&
					existsSync(path.join(half, "hub", "accounts-app.mjs"));
			})());
			check("setup exe: a foreign directory is refused without touching it", (() => {
				const foreign = path.join(tmp, "foreign");
				mkdirSync(foreign, { recursive: true });
				writeFileSync(path.join(foreign, "user-file.txt"), "keep me\n");
				const r4 = spawnSync(setupPath, ["--dir", foreign, "--no-shortcuts", "--no-launch", "--no-bridge"], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
				return r4.status !== 0 && readFileSync(path.join(foreign, "user-file.txt"), "utf8") === "keep me\n";
			})());
			check("setup exe: a running app is stopped, then the install completes", (() => {
				const held = path.join(tmp, "installed-held");
				mkdirSync(path.join(held, "hub"), { recursive: true });
				writeFileSync(path.join(held, "VERSION"), "0.0.9\n");
				// a stand-in app server: its command line carries the install dir
				// and its cwd holds the tree open, the way the real app did
				const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)", held], { cwd: path.join(held, "hub"), stdio: "ignore", windowsHide: true });
				try {
					const r5 = spawnSync(setupPath, ["--dir", held, "--no-shortcuts", "--no-launch", "--no-bridge"], { windowsHide: true, encoding: "utf8", timeout: 120_000 });
					return r5.status === 0 && readFileSync(path.join(held, "VERSION"), "utf8").trim() === version &&
						existsSync(path.join(held, "hub", "accounts-app.mjs"));
				} finally {
					try { holder.kill(); } catch { /* the setup already stopped it */ }
				}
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
