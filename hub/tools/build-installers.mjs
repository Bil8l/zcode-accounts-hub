/**
 * build-installers.mjs: builds every release artifact with one command, no CI
 * jobs involved and no dependencies beyond Node itself.
 *
 *   node hub/tools/build-installers.mjs             build into dist/
 *   node hub/tools/build-installers.mjs --release   build, then publish the
 *                                                   GitHub Release v<VERSION>
 *   node hub/tools/build-installers.mjs --out <dir> build somewhere else
 *
 * Artifacts (VERSION comes from the repo root VERSION file, "0.1.0" style):
 *   zcode-accounts-<semver>.zip           the app tree from `git archive`
 *                                         HEAD, the asset the in-app
 *                                         auto-update consumes (see
 *                                         hub/updater.mjs, "Release
 *                                         contract")
 *   SHA256SUMS.txt                        sha256sum lines for every artifact
 *   ZCode-Accounts-Setup-<semver>.exe     Windows setup, a Node single
 *                                         executable (SEA): the release zip
 *                                         rides along as an embedded asset
 *                                         and hub/tools/sea-setup.cjs
 *                                         installs it per-user, adds the
 *                                         shortcuts and starts the app. No
 *                                         Node is needed on the machine to
 *                                         run the installer itself. Built
 *                                         on Windows only (macOS SEA builds
 *                                         need code signing); the other
 *                                         artifacts build anywhere.
 *   ZCode-Accounts-<semver>-macOS.tar.gz  the macOS app bundle
 *                                         (ZCode Accounts.app with
 *                                         Contents/Info.plist, a Contents/
 *                                         MacOS launcher and the app under
 *                                         Contents/Resources/app). The tar
 *                                         stream is written by hand so the
 *                                         launcher's executable bit is
 *                                         preserved no matter what host
 *                                         builds it (Windows cannot set
 *                                         Unix modes). The app inside still
 *                                         needs Node.js on the Mac to run.
 *
 * Every artifact is verified before the script reports success: the zip
 * listing and its VERSION are checked, the bundle tar is parsed back (modes,
 * launcher, plist), the setup exe is launched with --version and must answer
 * with its version, and every checksum is recomputed. --release additionally
 * checks `gh auth status`, refuses an existing v<semver> tag and publishes
 * with `gh release create --generate-notes`.
 *
 * The script only writes inside its out dir and inside mkdtemp folders under
 * os.tmpdir(); it starts nothing long-running, kills nothing and touches
 * nothing else (the only outside writes are the npm cache that `npx postject`
 * keeps for itself). Nothing here is Windows-only: system commands used are
 * git, gh, tar and the SEA toolchain, all of them cross-platform.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { parseSums, sha256File } from "../updater.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.dirname(path.dirname(HERE)); // hub/tools -> hub -> repo
const HUB = path.dirname(HERE);

export const REPO = "Bil8l/zcode-accounts-hub";
export const SEA_MIN_NODE = "20.12.0"; // --experimental-sea-config + sea.getAsset
export const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
export const SUMS_NAME = "SHA256SUMS.txt";
export const MAC_LAUNCHER_NAME = "ZCode Accounts";
export const BUNDLE_ROOT = "ZCode Accounts.app";
export const ICNS_NAME = "ZCodeAccounts.icns";
/** Files lifted out of the committed tree into the setup exe (export-ignore
 * keeps them out of the release zip, but the .cmd installer flow ships them
 * and the app tells users to re-run the patch after a bridge update). */
export const EXTRA_FILES = ["patch-zcode-acp-server.mjs", "patch-t3-nightly.mjs", "set-model-context-window.mjs", "run-finalize.vbs"];
/** A fixed timestamp for every tar entry so builds are reproducible byte for
 * byte (2024-01-01T00:00:00Z). */
const TAR_MTIME = 1704067200;

/* ---------- small pure helpers (tested by test-build-installers.mjs) ---------- */

/** Semver triple read from the repo-root VERSION file; v-prefix tolerated. */
export function readVersion(root = REPO_ROOT) {
	const file = path.join(root, "VERSION");
	let text;
	try {
		text = readFileSync(file, "utf8").trim();
	} catch {
		throw new Error(`VERSION not found at ${file}; run this script from a checkout of the repo`);
	}
	if (!/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(text)) {
		throw new Error(`VERSION at ${file} is not a semver version: "${text}"`);
	}
	return text.replace(/^v/, "");
}

/** True when `current` (process.versions.node) is at least `min`. */
export function semverAtLeast(current, min) {
	const parse = (v) => String(v).split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
	const a = parse(current);
	const b = parse(min);
	for (let i = 0; i < 3; i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	}
	return true;
}

/** Guard for the SEA toolchain: a clear message instead of a confusing one. */
export function checkSeaNode(current = process.versions.node) {
	if (!semverAtLeast(current, SEA_MIN_NODE)) {
		throw new Error(`Node ${current} is too old for the single executable build; Node ${SEA_MIN_NODE} or newer is required (run the build with a newer Node)`);
	}
	return true;
}

/**
 * `--release`, `--out <dir>`; anything else is refused with the usage, so a
 * typo can never silently skip a step.
 */
export function parseArgs(argv) {
	const args = { release: false, out: null };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--release") args.release = true;
		else if (a === "--out") {
			const v = argv[++i];
			if (!v || v.startsWith("--")) throw new Error("--out needs a directory\n" + USAGE);
			args.out = v;
		} else throw new Error(`unknown argument "${a}"\n` + USAGE);
	}
	return args;
}

/** The release contract names (updater.mjs looks for the zip's exact name). */
export function artifactNames(version) {
	return {
		zip: `zcode-accounts-${version}.zip`,
		setup: `ZCode-Accounts-Setup-${version}.exe`,
		mac: `ZCode-Accounts-${version}-macOS.tar.gz`,
		sums: SUMS_NAME,
	};
}

/** sha256sum lines: "<hash>  <name>" with LF endings (parseSums reads it back). */
export function sumsText(entries) {
	return entries.map((e) => `${e.hash}  ${e.name}\n`).join("");
}

/** The sea-config.json handed to `node --experimental-sea-config`. */
export function renderSeaConfig({ main, output, assets }) {
	return JSON.stringify({ main, output, disableExperimentalSEAWarning: true, useSnapshot: false, assets }, null, 2) + "\n";
}

/* ---------- hand-written container formats (the app stays zero-dependency;
   the repo already writes PNG and ICO by hand in build-icon.mjs) ---------- */

/**
 * The entries of a zip buffer, inflated (store and deflate, what git archive
 * writes). Reads the central directory, whose sizes are always present, so
 * data-descriptor style local headers are fine. mode comes from the Unix
 * attrs git stores (0o644 / 0o755 / 0); dir is true for "name/" entries.
 */
export function zipReadEntries(buf) {
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
	}
	if (eocd < 0) throw new Error("not a zip archive (no end of central directory)");
	const count = buf.readUInt16LE(eocd + 10);
	let off = buf.readUInt32LE(eocd + 16);
	const out = [];
	for (let n = 0; n < count; n++) {
		if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("corrupt zip: bad central directory entry");
		const method = buf.readUInt16LE(off + 10);
		const compSize = buf.readUInt32LE(off + 20);
		const nameLen = buf.readUInt16LE(off + 28);
		const extraLen = buf.readUInt16LE(off + 30);
		const commentLen = buf.readUInt16LE(off + 32);
		const extAttrs = buf.readUInt32LE(off + 38);
		const localOff = buf.readUInt32LE(off + 42);
		const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
		if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`corrupt zip: bad local header for ${name}`);
		const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
		const raw = buf.subarray(dataStart, dataStart + compSize);
		let data;
		if (method === 0) data = Buffer.from(raw); // copy, so the big buffer is not pinned
		else if (method === 8) data = zlib.inflateRawSync(raw);
		else throw new Error(`unsupported zip method ${method} for ${name}`);
		const mode = (extAttrs >>> 16) & 0o7777;
		out.push({ name, dir: name.endsWith("/"), mode, data });
		off += 46 + nameLen + extraLen + commentLen;
	}
	return out;
}

/**
 * ustar: a tar archive buffer from entries {name, mode, type, data}. Fixed
 * mtime, root owner, no dev fields: the same tree always produces the same
 * bytes, on any host. Names must fit the ustar name field (they do: the
 * longest bundle path is well under 100 chars).
 */
export function buildTar(entries) {
	const blocks = [];
	for (const e of entries) {
		let name = e.name;
		let prefix = "";
		if (Buffer.byteLength(name, "utf8") > 100) {
			// ustar: split at a "/" so the head rides in the 155-byte prefix field
			let cut = -1;
			for (let i = 0; i <= 155 && i < name.length - 1; i++) {
				if (name[i] === "/" && Buffer.byteLength(name.slice(i + 1), "utf8") <= 100) { cut = i; break; }
			}
			if (cut < 0) throw new Error(`tar: name cannot fit ustar name and prefix fields: ${e.name}`);
			prefix = name.slice(0, cut);
			name = name.slice(cut + 1);
		}
		const data = e.type === "dir" ? Buffer.alloc(0) : e.data;
		const header = Buffer.alloc(512, 0);
		header.write(name, 0, 100, "utf8");
		header.write(prefix, 345, 155, "utf8");
		header.write((((e.mode ?? 0o644) & 0o7777)).toString(8).padStart(7, "0") + "\0", 100, 8, "latin1");
		header.write("0000000\0", 108, 8, "latin1"); // uid
		header.write("0000000\0", 116, 8, "latin1"); // gid
		header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "latin1");
		header.write(TAR_MTIME.toString(8).padStart(11, "0") + "\0", 136, 12, "latin1");
		header.write("        ", 148, 8, "latin1"); // checksum, while summing
		header.write(e.type === "dir" ? "5" : "0", 156, 1, "latin1");
		header.write("ustar\0", 257, 6, "latin1");
		header.write("00", 263, 2, "latin1");
		header.write("root", 265, 32, "latin1");
		header.write("root", 297, 32, "latin1");
		let sum = 0;
		for (const b of header) sum += b;
		header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
		blocks.push(header, data);
		const pad = (512 - (data.length % 512)) % 512;
		if (pad) blocks.push(Buffer.alloc(pad, 0));
	}
	blocks.push(Buffer.alloc(1024, 0)); // two zero blocks end the archive
	return Buffer.concat(blocks);
}

/** The inverse of buildTar, for verification and the tests. */
export function readTar(buf) {
	const out = [];
	let off = 0;
	while (off + 512 <= buf.length) {
		const header = buf.subarray(off, off + 512);
		if (header.every((b) => b === 0)) break;
		const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
		const prefix = header.subarray(345, 345 + 155).toString("utf8").replace(/\0.*$/, "");
		const fullName = prefix ? `${prefix}/${name}` : name;
		const size = parseInt(header.subarray(124, 136).toString("latin1").replace(/\0.*$/, "").trim(), 8);
		const mode = parseInt(header.subarray(100, 108).toString("latin1").replace(/\0.*$/, "").trim(), 8) || 0;
		const typeflag = header.subarray(156, 157).toString("latin1");
		off += 512;
		out.push({ name: fullName, mode, size, type: typeflag === "5" ? "dir" : "file", data: buf.subarray(off, off + size) });
		off += size + ((512 - (size % 512)) % 512);
	}
	return out;
}

export function readTarGz(buf) {
	return readTar(zlib.gunzipSync(buf));
}

/**
 * An .icns from PNG buffers (what macOS reads inside CFBundleIconFile):
 * PNG payloads ride in as-is under the icp4/icp5/ic07/ic08 type codes.
 */
export function buildIcns(pngBySize) {
	const types = [[16, "icp4"], [32, "icp5"], [128, "ic07"], [256, "ic08"]];
	const chunks = [];
	let total = 8;
	for (const [size, code] of types) {
		const png = pngBySize.get(size);
		if (!png) continue;
		total += 8 + png.length;
		chunks.push({ code, png });
	}
	if (!chunks.length) throw new Error("icns: no usable PNG sizes (need 16, 32, 128 or 256)");
	const out = Buffer.alloc(total);
	out.write("icns", 0, "latin1");
	out.writeUInt32BE(total, 4);
	let off = 8;
	for (const c of chunks) {
		out.write(c.code, off, "latin1");
		out.writeUInt32BE(8 + c.png.length, off + 4);
		c.png.copy(out, off + 8);
		off += 8 + c.png.length;
	}
	return out;
}

/* ---------- the macOS bundle ---------- */

/** The Contents/MacOS launcher: LF endings, exec bit set by the tar writer. */
export const MAC_LAUNCHER = [
	"#!/bin/sh",
	"# ZCode Accounts: starts the app from inside this bundle.",
	"# Needs Node.js on the machine; it looks on PATH, then the usual spots.",
	"set -e",
	'HERE="$(cd "$(dirname "$0")" && pwd)"',
	'APP="$HERE/../Resources/app"',
	'NODE_BIN="$(command -v node || true)"',
	'if [ -z "$NODE_BIN" ]; then',
	'  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do',
	'    if [ -x "$c" ]; then NODE_BIN="$c"; break; fi',
	"  done",
	"fi",
	'if [ -z "$NODE_BIN" ]; then',
	'  echo "ZCode Accounts needs Node.js. Install it from https://nodejs.org, then open this app again." >&2',
	"  exit 1",
	"fi",
	'exec "$NODE_BIN" "$APP/hub/accounts-app.mjs" "$@"',
	"",
].join("\n");

/** Contents/Info.plist for the bundle (icon adds CFBundleIconFile). */
export function renderInfoPlist(version, icon) {
	const iconKey = icon ? "\t<key>CFBundleIconFile</key>\n\t<string>ZCodeAccounts</string>\n" : "";
	return `<?xml version="1.0" encoding="UTF-8"?>\n` +
		`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
		`<plist version="1.0">\n<dict>\n` +
		`${iconKey}` +
		`\t<key>CFBundleName</key>\n\t<string>ZCode Accounts</string>\n` +
		`\t<key>CFBundleDisplayName</key>\n\t<string>ZCode Accounts</string>\n` +
		`\t<key>CFBundleExecutable</key>\n\t<string>${MAC_LAUNCHER_NAME}</string>\n` +
		`\t<key>CFBundleIdentifier</key>\n\t<string>com.zcode.accounts-hub</string>\n` +
		`\t<key>CFBundleVersion</key>\n\t<string>${version}</string>\n` +
		`\t<key>CFBundleShortVersionString</key>\n\t<string>${version}</string>\n` +
		`\t<key>CFBundlePackageType</key>\n\t<string>APPL</string>\n` +
		`\t<key>CFBundleInfoDictionaryVersion</key>\n\t<string>6.0</string>\n` +
		`\t<key>LSMinimumSystemVersion</key>\n\t<string>10.15</string>\n` +
		`</dict>\n</plist>\n`;
}

/** Structural plist check (no XML parser in the stdlib; the bundle plist is
 * generated here, so this only has to catch what this script could break). */
export function plistProblems(xml) {
	const problems = [];
	for (const key of ["CFBundleName", "CFBundleDisplayName", "CFBundleExecutable", "CFBundleIdentifier", "CFBundleVersion", "CFBundleShortVersionString", "CFBundlePackageType"]) {
		if (!xml.includes(`<key>${key}</key>`)) problems.push(`missing key ${key}`);
	}
	const open = (xml.match(/<dict>/g) ?? []).length;
	const close = (xml.match(/<\/dict>/g) ?? []).length;
	if (!open || open !== close) problems.push("dict tags do not balance");
	if (!xml.startsWith('<?xml version="1.0"')) problems.push("missing XML declaration");
	if (!/<plist version="1.0">/.test(xml)) problems.push("missing plist root");
	if (xml.includes("\r")) problems.push("CR found: the plist must keep Unix line endings");
	if (/[\u2014\u2013\u201c\u201d\u2018\u2019]/.test(xml)) problems.push("dash or curly quote found");
	return problems;
}

/**
 * The bundle's tar entries from the app zip's entries: Contents/Info.plist,
 * the Contents/MacOS launcher (mode 0o755, whatever host builds it), the icon
 * when the PNGs for it are present, and the app tree under
 * Contents/Resources/app. App scripts that the git index marks executable
 * (.command launchers) keep their bit; everything else is 0o644.
 */
export function bundleEntries({ version, app, icns }) {
	const entries = [];
	const dir = (name) => entries.push({ name, mode: 0o755, type: "dir" });
	dir(BUNDLE_ROOT);
	dir(`${BUNDLE_ROOT}/Contents`);
	dir(`${BUNDLE_ROOT}/Contents/MacOS`);
	dir(`${BUNDLE_ROOT}/Contents/Resources`);
	entries.push({ name: `${BUNDLE_ROOT}/Contents/Info.plist`, mode: 0o644, type: "file", data: Buffer.from(renderInfoPlist(version, !!icns), "utf8") });
	entries.push({ name: `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`, mode: 0o755, type: "file", data: Buffer.from(MAC_LAUNCHER, "utf8") });
	if (icns) entries.push({ name: `${BUNDLE_ROOT}/Contents/Resources/${ICNS_NAME}`, mode: 0o644, type: "file", data: icns });
	const prefix = `${BUNDLE_ROOT}/Contents/Resources/app/`;
	const sorted = [...app].filter((e) => !e.dir).sort((a, b) => a.name.localeCompare(b.name));
	for (const e of sorted) {
		if (e.name.split("/").includes("..")) throw new Error(`zip entry escapes the package: ${e.name}`);
		const mode = e.mode & 0o111 ? 0o755 : 0o644;
		entries.push({ name: prefix + e.name, mode, type: "file", data: e.data });
	}
	return entries;
}

/* ---------- process helpers ---------- */

/** spawnSync with windowsHide and an error that says what was missing. */
function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { windowsHide: true, encoding: "utf8", ...opts });
	if (r.error) throw new Error(`${cmd} could not run: ${r.error.message}`);
	return r;
}

function sizeOf(file) {
	return `${Math.round(statSync(file).size / 1024)} KB`;
}

function git(args, opts = {}) {
	return run("git", args, { cwd: REPO_ROOT, ...opts });
}

/** npx from the npm that ships next to this Node (no shell, no .cmd spawn). */
function npx(args, opts = {}) {
	const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
	if (existsSync(npmCli)) return run(process.execPath, [npmCli, ...args], opts);
	return run("npx", args, { shell: true, ...opts }); // npm not beside node: last resort
}

/* ---------- build steps ---------- */

/** Step 1: the app zip, straight from the committed tree (export-ignore decides
 * what ships; the updater's contract names it zcode-accounts-<ver>.zip). */
function buildZip(outDir, names) {
	const zipPath = path.join(outDir, names.zip);
	const r = git(["archive", "--format=zip", "-o", zipPath, "HEAD"]);
	if (r.status !== 0) throw new Error(`git archive failed: ${String(r.stderr || r.stdout).trim().slice(0, 300)}`);
	// Verify: the entries a user of the zip needs, and the VERSION inside it.
	const entries = zipReadEntries(readFileSync(zipPath));
	const has = (n) => entries.some((e) => e.name === n);
	for (const need of ["hub/accounts-app.mjs", "hub/static/app.js", "VERSION", "hub/updater.mjs"]) {
		if (!has(need)) throw new Error(`${names.zip} is missing ${need}; the app package would be incomplete`);
	}
	const zipVersion = entries.find((e) => e.name === "VERSION")?.data.toString("utf8").trim();
	if (zipVersion !== names.version) throw new Error(`${names.zip} carries VERSION "${zipVersion}", expected "${names.version}"`);
	return zipPath;
}

/** Step 2: the macOS bundle tar.gz, assembled in memory from the app zip. */
function buildMacBundle(outDir, names, zipPath) {
	const app = zipReadEntries(readFileSync(zipPath));
	// The icon: PNGs rendered by hub/tools/build-icon.mjs ride in the app tree.
	const png = (n) => app.find((e) => e.name === `hub/static/icon-preview/${n}`)?.data;
	const pngBySize = new Map();
	for (const size of [16, 32, 256]) {
		const data = png(`icon-${size}.png`);
		if (data) pngBySize.set(size, data);
	}
	let icns = null;
	try {
		icns = buildIcns(pngBySize);
	} catch {
		console.log("      note: no icon PNGs in the app tree; the bundle ships without an icon");
	}
	const tar = buildTar(bundleEntries({ version: names.version, app, icns }));
	const macPath = path.join(outDir, names.mac);
	writeFileSync(macPath, zlib.gzipSync(tar, { level: 9 }));
	// Verify: parse it back, then unpack it with the system tar as a cross-check.
	const read = readTarGz(readFileSync(macPath));
	const launcher = read.find((e) => e.name === `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`);
	const plist = read.find((e) => e.name === `${BUNDLE_ROOT}/Contents/Info.plist`);
	const problems = plist ? plistProblems(plist.data.toString("utf8")) : ["Info.plist missing"];
	if (!launcher || launcher.mode !== 0o755 || launcher.data.subarray(0, 9).toString("utf8") !== "#!/bin/sh") {
		throw new Error(`${names.mac}: the launcher is missing, not 0755, or has no shebang`);
	}
	if (problems.length) throw new Error(`${names.mac}: Info.plist problems: ${problems.join("; ")}`);
	const appEntry = read.find((e) => e.name === `${BUNDLE_ROOT}/Contents/Resources/app/hub/accounts-app.mjs`);
	if (!appEntry || appEntry.size === 0) throw new Error(`${names.mac}: the app tree did not make it into the bundle`);
	try {
		const unpack = mkdtempSync(path.join(os.tmpdir(), "zca-bundle-check-"));
		try {
			run("tar", ["-xzf", macPath, "-C", unpack]);
			const wanted = [
				path.join(unpack, BUNDLE_ROOT, "Contents", "Info.plist"),
				path.join(unpack, BUNDLE_ROOT, "Contents", "Resources", "app", "hub", "accounts-app.mjs"),
			];
			for (const f of wanted) {
				if (!existsSync(f)) throw new Error(`${names.mac}: the system tar did not unpack ${f}`);
			}
		} finally {
			rmSync(unpack, { recursive: true, force: true });
		}
	} catch (e) {
		if (String(e.message).includes("could not run")) {
			console.log(`      note: system tar unavailable, header parse only (${e.message})`);
		} else throw e;
	}
	return macPath;
}

/** Step 3: the Windows setup exe. Node SEA: blob from sea-config, node.exe
 * copy, postject injection, then a live --version check. Windows only. */
function buildSetupExe(outDir, names, zipPath, tmp) {
	if (process.platform !== "win32") {
		console.log("      skipped: the setup exe builds on Windows (macOS SEA needs code signing)");
		return null;
	}
	checkSeaNode();
	const seaDir = path.join(tmp, "sea");
	mkdirSync(seaDir, { recursive: true });
	copyFileSync(zipPath, path.join(seaDir, "app.zip"));
	writeFileSync(path.join(seaDir, "version.txt"), names.version + "\n");
	copyFileSync(path.join(HUB, "tools", "sea-setup.cjs"), path.join(seaDir, "sea-setup.cjs"));
	// The patch scripts are export-ignored, so they are not in the zip; lift
	// them from the committed tree straight into the exe as extra assets.
	const extraDir = path.join(seaDir, "extra");
	mkdirSync(extraDir, { recursive: true });
	const assets = { "app.zip": "app.zip", "version.txt": "version.txt" };
	for (const rel of EXTRA_FILES) {
		try {
			const r = git(["show", `HEAD:${rel}`]);
			if (r.status === 0 && r.stdout) {
				writeFileSync(path.join(extraDir, path.basename(rel)), r.stdout);
				assets[`extra/${path.basename(rel)}`] = `extra/${path.basename(rel)}`;
			} else console.log(`      note: ${rel} not in the committed tree, skipped`);
		} catch { console.log(`      note: ${rel} skipped`); }
	}
	writeFileSync(path.join(seaDir, "sea-config.json"), renderSeaConfig({ main: "sea-setup.cjs", output: "setup.blob", assets }));
	const r1 = run(process.execPath, ["--experimental-sea-config", "sea-config.json"], { cwd: seaDir });
	if (r1.status !== 0) throw new Error(`sea-config failed: ${String(r1.stderr || r1.stdout).trim().slice(0, 300)}`);
	const blobPath = path.join(seaDir, "setup.blob");
	const setupPath = path.join(outDir, names.setup);
	copyFileSync(process.execPath, setupPath);
	const r2 = npx(["--yes", "postject", setupPath, "NODE_SEA_BLOB", blobPath, "--sentinel-fuse", SEA_FUSE]);
	if (r2.status !== 0) throw new Error(`postject failed: ${String(r2.stderr || r2.stdout).trim().slice(0, 400)}`);
	// Verify: the exe must run (full path; a bare name can fail from cmd) and
	// print its version. "signature seems corrupted" from postject is normal.
	const r3 = run(setupPath, ["--version"], { timeout: 60_000 });
	if (r3.status !== 0 || !String(r3.stdout).includes(names.version)) {
		throw new Error(`the setup exe did not answer --version with ${names.version} (exit ${r3.status}): ${String(r3.stderr || r3.stdout).trim().slice(0, 300)}`);
	}
	return setupPath;
}

/** Step 4: SHA256SUMS.txt over everything built, then re-read and recompute. */
function buildSums(outDir, names, files) {
	const entries = files.map((file) => ({ name: path.basename(file), hash: sha256File(file) }));
	const sumsPath = path.join(outDir, names.sums);
	writeFileSync(sumsPath, sumsText(entries));
	const parsed = parseSums(readFileSync(sumsPath, "utf8"));
	for (const e of entries) {
		if (parsed.get(e.name) !== sha256File(path.join(outDir, e.name))) {
			throw new Error(`checksum mismatch after writing SHA256SUMS.txt for ${e.name}`);
		}
	}
	return sumsPath;
}

/** Drop stale artifacts of older versions from the out dir. */
function cleanOutDir(outDir, names) {
	if (!existsSync(outDir)) return;
	for (const f of readdirSync(outDir)) {
		if (f !== names.zip && f !== names.setup && f !== names.mac && f !== names.sums &&
			(f.startsWith("zcode-accounts-") || f.startsWith("ZCode-Accounts-") || f === SUMS_NAME)) {
			rmSync(path.join(outDir, f), { force: true });
			console.log(`      removed stale ${f}`);
		}
	}
}

const USAGE =
	"Usage: node hub/tools/build-installers.mjs [--release] [--out <dir>]\n" +
	"  builds the release zip, SHA256SUMS.txt, the Windows setup exe and the\n" +
	"  macOS app bundle into dist/ (or --out <dir>); --release publishes them\n" +
	"  as the GitHub Release v<VERSION> with gh.";

/* ---------- main ---------- */

export async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	checkSeaNode();
	const version = readVersion();
	const names = { ...artifactNames(version), version };
	const outDir = path.resolve(args.out ?? path.join(REPO_ROOT, "dist"));
	mkdirSync(outDir, { recursive: true });
	cleanOutDir(outDir, names);
	const tmp = mkdtempSync(path.join(os.tmpdir(), "zca-build-"));
	try {
		console.log(`Building ZCode Accounts ${version} into ${outDir}`);
		console.log("[1/4] App zip (git archive HEAD)");
		const zipPath = buildZip(outDir, names);
		console.log(`      ${names.zip} (${sizeOf(zipPath)})`);
		console.log("[2/4] macOS app bundle");
		const macPath = buildMacBundle(outDir, names, zipPath);
		console.log(`      ${names.mac} (${sizeOf(macPath)})`);
		console.log("[3/4] Windows setup exe (Node SEA)");
		const setupPath = buildSetupExe(outDir, names, zipPath, tmp);
		if (setupPath) console.log(`      ${names.setup} (${sizeOf(setupPath)})`);
		console.log("[4/4] SHA256SUMS.txt");
		const built = [zipPath, macPath, setupPath].filter(Boolean);
		const sumsPath = buildSums(outDir, names, built);
		console.log(`      ${names.sums} (${built.length} artifacts covered)`);
		console.log("All artifacts built and verified.");
		if (args.release) {
			console.log(`Publishing the GitHub Release v${version}`);
			await publishRelease({ names, outDir, files: [...built, sumsPath] });
		}
		console.log("Done.");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

/** gh checks, then `gh release create` with every artifact. */
async function publishRelease({ names, outDir, files }) {
	const auth = run("gh", ["auth", "status"]);
	if (auth.status !== 0) {
		throw new Error(`gh is not authenticated (gh auth status exited ${auth.status}). Run "gh auth login" first`);
	}
	const view = run("gh", ["release", "view", `v${names.version}`, "--repo", REPO]);
	if (view.status === 0) {
		throw new Error(`Release v${names.version} already exists on ${REPO}; bump VERSION first (or delete that release)`);
	}
	const missing = files.filter((f) => !existsSync(f));
	if (missing.length) throw new Error(`refusing to publish: missing artifacts ${missing.join(", ")}`);
	const created = run("gh", ["release", "create", `v${names.version}`, ...files, "--repo", REPO, "--title", `v${names.version}`, "--generate-notes"]);
	if (created.status !== 0) throw new Error(`gh release create failed: ${String(created.stderr || created.stdout).trim().slice(0, 400)}`);
	console.log(String(created.stdout).trim() || `Release v${names.version} published.`);
}

/* Run when invoked directly (not when the tests import this module). */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
	main().catch((e) => {
		console.error(`Build failed: ${e.message}`);
		process.exitCode = 1;
	});
}
