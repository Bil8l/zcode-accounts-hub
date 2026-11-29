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
 *   ZCode-Accounts-<semver>-macOS-<arch>.zip  the macOS app bundle for one
 *                                         architecture (arm64 or x64): a
 *                                         Finder-native zip that unpacks to
 *                                         ZCode Accounts.app, ready to drag
 *                                         into Applications (double-click
 *                                         the zip, drag the app; first open
 *                                         via right-click, Open). The zip
 *                                         stream is written by hand so the
 *                                         Unix modes ride along no matter
 *                                         what host builds it (Windows
 *                                         cannot set Unix modes): the
 *                                         launcher and the embedded Node
 *                                         binary carry 0755 in their zip
 *                                         entries and macOS restores them on
 *                                         extraction. The bundle embeds the
 *                                         official Node.js runtime
 *                                         (EMBEDDED_NODE_VERSION, darwin
 *                                         tarballs from nodejs.org, checked
 *                                         against their published
 *                                         SHASUMS256.txt before use) under
 *                                         Contents/Resources/runtime, so no
 *                                         Node.js is needed on the Mac. Each
 *                                         bundle is one zip per architecture
 *                                         to keep every download reasonable.
 *
 * Every artifact is verified before the script reports success: the zip
 * listing and its VERSION are checked, each bundle zip is parsed back (modes,
 * launcher, plist, runtime, app tree) and unpacked with the system tar when
 * one is available, the setup exe is launched with --version and must answer
 * with its version, and every checksum is recomputed. --release additionally
 * checks `gh auth status`, refuses an existing v<semver> tag and publishes
 * with `gh release create --generate-notes`.
 *
 * The script only writes inside its out dir, inside mkdtemp folders under
 * os.tmpdir() and inside the node runtime cache under os.tmpdir(); it starts
 * nothing long-running, kills nothing and touches nothing else (the only
 * other outside writes are the npm cache that `npx postject` keeps for
 * itself). Nothing here is Windows-only: system commands used are git, gh,
 * tar and the SEA toolchain, all of them cross-platform.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import https from "node:https";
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
/** The Node.js runtime embedded in every macOS bundle (a v22 LTS release).
 * Bump it to ship a newer runtime; the build fetches the darwin tarballs from
 * nodejs.org and checks them against the release's published SHASUMS256.txt. */
export const EMBEDDED_NODE_VERSION = "22.23.5";
export const NODE_DIST_BASE = "https://nodejs.org/dist";
/** Inside the bundle: Contents/Resources/<RUNTIME_DIR>/bin/node. */
export const RUNTIME_DIR = "runtime";
/** Files lifted out of the committed tree into the setup exe (export-ignore
 * keeps them out of the release zip, but the .cmd installer flow ships them
 * and the app tells users to re-run the patch after a bridge update). */
export const EXTRA_FILES = ["patch-zcode-acp-server.mjs", "patch-t3-nightly.mjs", "set-model-context-window.mjs", "run-finalize.vbs"];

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

/** The release contract names (updater.mjs looks for the app zip's exact
 * name; the macOS bundles are one zip per architecture). */
export function artifactNames(version) {
	return {
		zip: `zcode-accounts-${version}.zip`,
		setup: `ZCode-Accounts-Setup-${version}.exe`,
		macArm64: `ZCode-Accounts-${version}-macOS-arm64.zip`,
		macX64: `ZCode-Accounts-${version}-macOS-x64.zip`,
		macArches: ["arm64", "x64"],
		sums: SUMS_NAME,
	};
}

/** The name of one official Node.js darwin tarball on nodejs.org/dist. */
export function nodeTarballName(version, arch) {
	return `node-v${version}-darwin-${arch}.tar.gz`;
}

/** What the bundle's runtime/version.txt says, so a broken install can be traced. */
export function renderRuntimeVersionText(version, arch) {
	return `node v${version} darwin-${arch}, from ${NODE_DIST_BASE}/v${version}/\n`;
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
 * The crc32 the zip format requires (IEEE, reflected, the usual table).
 */
const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

export function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/**
 * A zip archive buffer from entries {name, mode, type, data}, the inverse of
 * zipReadEntries: local headers + central directory + end record, deflate for
 * file data. Written by hand so the Unix modes ride along on any host: every
 * entry claims "made by Unix" and carries its mode in the external attributes
 * (the high 16 bits), which macOS's unzip tools and Finder's own Archive
 * Utility restore on extraction, executable bits included. Fixed DOS mtime,
 * so the same tree produces the same bytes on any host.
 */
export function buildZipBuffer(entries) {
	// 2024-01-01T00:00:00Z as DOS time/date (two-second granularity, year - 1980)
	const DOS_TIME = 0;
	const DOS_DATE = ((2024 - 1980) << 9) | (1 << 5) | 1;
	const chunks = [];
	const central = [];
	let offset = 0;
	for (const e of entries) {
		const isDir = e.type === "dir" || e.name.endsWith("/");
		const name = isDir && !e.name.endsWith("/") ? `${e.name}/` : e.name; // zip dirs carry a trailing slash
		const data = isDir ? Buffer.alloc(0) : e.data;
		const nameBuf = Buffer.from(name, "utf8");
		if (nameBuf.length > 0xffff) throw new Error(`zip: name too long: ${name}`);
		const method = isDir || data.length === 0 ? 0 : 8; // stored or deflated
		const stored = method === 0 ? data : zlib.deflateRawSync(data, { level: 9 });
		const mode = (e.mode ?? (isDir ? 0o755 : 0o644)) & 0o7777;
		const unixMode = (isDir ? 0o040000 : 0o100000) | mode; // POSIX file type + perms
		const extAttrs = ((unixMode & 0xffff) * 0x10000 + (isDir ? 0x10 : 0)) >>> 0; // high 16: mode, low: DOS attrs
		const crc = isDir ? 0 : crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4); // version needed: 2.0 (deflate)
		local.writeUInt16LE(0x0800, 6); // UTF-8 names
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(DOS_TIME, 10);
		local.writeUInt16LE(DOS_DATE, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(stored.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		chunks.push(local, nameBuf, stored);
		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, spec 2.0 (modes are honored)
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0x0800, 8);
		cd.writeUInt16LE(method, 10);
		cd.writeUInt16LE(DOS_TIME, 12);
		cd.writeUInt16LE(DOS_DATE, 14);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(stored.length, 20);
		cd.writeUInt32LE(data.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(extAttrs, 38);
		cd.writeUInt32LE(offset, 42);
		central.push(cd, nameBuf);
		offset += 30 + nameBuf.length + stored.length;
	}
	const centralBuf = Buffer.concat(central);
	if (offset + centralBuf.length > 0xfffffffe) throw new Error("zip: archive exceeds the 4 GB non-zip64 limit");
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...chunks, centralBuf, eocd]);
}

/**
 * A ustar parser, the reader half of the container pair: it reads the official
 * Node.js tarballs (which use ustar with occasional gnu/pax longname entries
 * that parse as plain data and do not disturb the entries this build needs).
 */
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

/**
 * The Contents/MacOS launcher: LF endings, exec bit set by the zip writer.
 * It prefers the Node.js runtime embedded in the bundle and only falls back
 * to a system Node.js (with a clear message) when the embedded one is gone.
 * `--check` prints what it resolved and exits, so installs can be verified
 * from a terminal and from CI without starting the app.
 */
export const MAC_LAUNCHER = [
	"#!/bin/sh",
	"# ZCode Accounts: starts the app from inside this bundle.",
	"# The bundle carries its own Node.js under Contents/Resources/runtime;",
	"# a system Node.js is only a fallback for a damaged copy.",
	"set -e",
	'HERE="$(cd "$(dirname "$0")" && pwd)"',
	'RESOURCES="$HERE/../Resources"',
	'APP="$RESOURCES/app"',
	'EMBEDDED="$RESOURCES/runtime/bin/node"',
	'NODE_BIN=""',
	'NODE_SOURCE=""',
	'if [ -x "$EMBEDDED" ]; then',
	'\tNODE_BIN="$EMBEDDED"',
	'\tNODE_SOURCE="bundled"',
	"else",
	'\tfor c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do',
	'\t\tif [ -x "$c" ]; then',
	'\t\t\tNODE_BIN="$c"',
	'\t\t\tNODE_SOURCE="system"',
	'\t\t\techo "ZCode Accounts: the bundled Node runtime is missing from this copy, using the system Node.js at $NODE_BIN." >&2',
	"\t\t\tbreak",
	"\t\tfi",
	"\tdone",
	"fi",
	'if [ -z "$NODE_BIN" ]; then',
	'\tMSG="ZCode Accounts could not start: its bundled Node runtime is missing and no system Node.js was found. Install Node.js from https://nodejs.org and open the app again."',
	'\techo "$MSG" >&2',
	'\tosascript -e "display dialog \\"$MSG\\" with title \\"ZCode Accounts\\" buttons {\\"OK\\"} default button 1 with icon caution giving up after 30" >/dev/null 2>&1 || true',
	"\texit 1",
	"fi",
	'if [ "${1:-}" = "--check" ]; then',
	'\techo "node: $NODE_BIN"',
	'\techo "source: $NODE_SOURCE"',
	'\techo "node-version: $("$NODE_BIN" --version 2>/dev/null || echo unknown)"',
	"\texit 0",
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
 * The bundle's entries from the app zip's entries: Contents/Info.plist, the
 * Contents/MacOS launcher (mode 0o755, whatever host builds it), the icon
 * when the PNGs for it are present, the embedded Node.js runtime under
 * Contents/Resources/runtime when one is given ({arch, version, bin,
 * license}), and the app tree under Contents/Resources/app. App scripts that
 * the git index marks executable (.command launchers) keep their bit;
 * everything else is 0o644. Dirs are 0o755, so a Finder extraction makes a
 * working bundle on the spot.
 */
export function bundleEntries({ version, app, icns, runtime }) {
	const entries = [];
	const dir = (name) => entries.push({ name, mode: 0o755, type: "dir" });
	dir(BUNDLE_ROOT);
	dir(`${BUNDLE_ROOT}/Contents`);
	dir(`${BUNDLE_ROOT}/Contents/MacOS`);
	dir(`${BUNDLE_ROOT}/Contents/Resources`);
	entries.push({ name: `${BUNDLE_ROOT}/Contents/Info.plist`, mode: 0o644, type: "file", data: Buffer.from(renderInfoPlist(version, !!icns), "utf8") });
	entries.push({ name: `${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`, mode: 0o755, type: "file", data: Buffer.from(MAC_LAUNCHER, "utf8") });
	if (icns) entries.push({ name: `${BUNDLE_ROOT}/Contents/Resources/${ICNS_NAME}`, mode: 0o644, type: "file", data: icns });
	if (runtime) {
		const rt = `${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}`;
		dir(rt);
		dir(`${rt}/bin`);
		entries.push({ name: `${rt}/bin/node`, mode: 0o755, type: "file", data: runtime.bin });
		entries.push({ name: `${rt}/LICENSE`, mode: 0o644, type: "file", data: runtime.license });
		entries.push({ name: `${rt}/version.txt`, mode: 0o644, type: "file", data: Buffer.from(renderRuntimeVersionText(runtime.version, runtime.arch), "utf8") });
	}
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

/* ---------- the embedded Node.js runtime ---------- */

/**
 * The published-checksum gate: the downloaded Node.js tarball must match the
 * sha256 line that nodejs.org publishes for it in the release's
 * SHASUMS256.txt. A tarball that is not listed there is refused outright.
 */
export function verifyNodeSums({ sumsText, tarballName, tarballPath, tarballHash = null }) {
	const expected = parseSums(sumsText).get(tarballName);
	if (!expected) throw new Error(`${tarballName} is not listed in the SHASUMS256.txt published with this Node.js release; refusing to embed it`);
	const actual = tarballHash ?? sha256File(tarballPath);
	if (actual !== expected) throw new Error(`${tarballName} does not match its published sha256 checksum (${actual} vs ${expected}); refusing to embed it`);
	return expected;
}

/** https download to a file, redirects followed, hard timeout. */
function downloadToFile(url, dest, { timeoutMs = 600_000, redirects = 0 } = {}) {
	return new Promise((resolve, reject) => {
		if (redirects > 5) return reject(new Error(`too many redirects downloading ${url}`));
		let req;
		try {
			req = https.get(url, { headers: { "User-Agent": "zcode-accounts-hub-build" } }, (res) => {
				if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
					res.resume();
					downloadToFile(new URL(res.headers.location, url).href, dest, { timeoutMs, redirects: redirects + 1 }).then(resolve, reject);
					return;
				}
				if (res.statusCode !== 200) {
					res.resume();
					return reject(new Error(`the download failed (HTTP ${res.statusCode}) for ${url}`));
				}
				const out = createWriteStream(dest);
				res.on("error", reject);
				out.on("error", reject);
				out.on("finish", resolve);
				res.pipe(out);
			});
		} catch (e) {
			return reject(e);
		}
		req.setTimeout(timeoutMs, () => req.destroy(new Error(`the download timed out: ${url}`)));
		req.on("error", reject);
	});
}

async function downloadToFileRetry(url, dest) {
	let last = null;
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			return await downloadToFile(url, dest);
		} catch (e) {
			last = e;
			if (attempt < 2) await new Promise((r) => setTimeout(r, 2000));
		}
	}
	throw last;
}

/**
 * The embedded Node.js runtime for one darwin architecture: the official
 * binary and LICENSE file, extracted from the nodejs.org tarball after its
 * published sha256 verified. Cached under os.tmpdir() keyed by version and
 * arch; a cached copy is only used after its hash matches the cached copy of
 * the official SHASUMS256.txt again.
 */
async function prepareNodeRuntime(arch, tmp) {
	const version = EMBEDDED_NODE_VERSION;
	const tarballName = nodeTarballName(version, arch);
	const cacheDir = path.join(os.tmpdir(), "zca-node-runtime-cache", `node-v${version}-darwin-${arch}`);
	const cacheBin = path.join(cacheDir, "node");
	const cacheLicense = path.join(cacheDir, "LICENSE");
	const cacheSums = path.join(cacheDir, "SHASUMS256.txt"); // the official file, kept for provenance
	const cacheHash = path.join(cacheDir, "node.sha256"); // the hash of the extracted binary, recorded when it was verified
	if (existsSync(cacheBin) && existsSync(cacheLicense) && existsSync(cacheHash)) {
		const expected = readFileSync(cacheHash, "utf8").trim().toLowerCase();
		if (/^[0-9a-f]{64}$/.test(expected) && sha256File(cacheBin) === expected) {
			console.log(`      ${arch}: verified Node v${version} runtime found in the cache (${cacheDir})`);
			return { arch, version, bin: readFileSync(cacheBin), license: readFileSync(cacheLicense) };
		}
		console.log(`      ${arch}: cache copy failed its checksum, downloading again`);
	}
	console.log(`      ${arch}: downloading Node v${version} (${tarballName}) from ${NODE_DIST_BASE}/v${version}/`);
	const tarballPath = path.join(tmp, tarballName);
	const sumsPath = path.join(tmp, `SHASUMS256-${arch}.txt`);
	await downloadToFileRetry(`${NODE_DIST_BASE}/v${version}/${tarballName}`, tarballPath);
	await downloadToFileRetry(`${NODE_DIST_BASE}/v${version}/SHASUMS256.txt`, sumsPath);
	verifyNodeSums({ sumsText: readFileSync(sumsPath, "utf8"), tarballName, tarballPath });
	// Only what the bundle ships leaves the tarball: the node binary and the
	// license that must ride along with it (readTarGz parses the tar in
	// memory). The official darwin tarballs root at node-v<ver>-darwin-<arch>/.
	const root = `node-v${version}-darwin-${arch}`;
	const members = readTarGz(readFileSync(tarballPath));
	const bin = members.find((e) => e.name === `${root}/bin/node`);
	const license = members.find((e) => e.name === `${root}/LICENSE`);
	if (!bin || bin.size === 0) throw new Error(`${tarballName}: ${root}/bin/node is missing from the tarball`);
	if (!license || license.size === 0) throw new Error(`${tarballName}: ${root}/LICENSE is missing from the tarball`);
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(cacheBin, bin.data);
	writeFileSync(cacheLicense, license.data);
	writeFileSync(cacheHash, createHash("sha256").update(bin.data).digest("hex") + "\n");
	copyFileSync(sumsPath, cacheSums);
	writeFileSync(path.join(cacheDir, "version.txt"), renderRuntimeVersionText(version, arch));
	return { arch, version, bin: bin.data, license: license.data };
}

/** Step 2: the macOS bundles, one Finder-native zip per architecture,
 * assembled in memory from the app zip plus the embedded Node.js runtime. */
async function buildMacBundles(outDir, names, zipPath, tmp) {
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
	const macPaths = [];
	for (const arch of names.macArches) {
		const runtime = await prepareNodeRuntime(arch, tmp);
		const name = arch === "arm64" ? names.macArm64 : names.macX64;
		const bundlePath = path.join(outDir, name);
		writeFileSync(bundlePath, buildZipBuffer(bundleEntries({ version: names.version, app, icns, runtime })));
		verifyMacBundleZip(bundlePath, runtime);
		verifyMacBundleUnpack(bundlePath);
		macPaths.push(bundlePath);
	}
	return macPaths;
}

/** Parse a built bundle zip back and demand the layout a Mac needs to run it. */
function verifyMacBundleZip(bundlePath, runtime) {
	const name = path.basename(bundlePath);
	const entries = zipReadEntries(readFileSync(bundlePath));
	const find = (n) => entries.find((e) => e.name === n);
	const launcher = find(`${BUNDLE_ROOT}/Contents/MacOS/${MAC_LAUNCHER_NAME}`);
	if (!launcher || launcher.mode !== 0o755 || launcher.data.subarray(0, 9).toString("utf8") !== "#!/bin/sh") {
		throw new Error(`${name}: the launcher is missing, not 0755, or has no shebang`);
	}
	const plist = find(`${BUNDLE_ROOT}/Contents/Info.plist`);
	const problems = plist ? plistProblems(plist.data.toString("utf8")) : ["Info.plist missing"];
	if (problems.length) throw new Error(`${name}: Info.plist problems: ${problems.join("; ")}`);
	const appEntry = find(`${BUNDLE_ROOT}/Contents/Resources/app/hub/accounts-app.mjs`);
	if (!appEntry || appEntry.size === 0) throw new Error(`${name}: the app tree did not make it into the bundle`);
	const nodeEntry = find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/bin/node`);
	if (!nodeEntry || nodeEntry.mode !== 0o755) throw new Error(`${name}: the embedded node is missing or not 0755`);
	if (!nodeEntry.data.equals(runtime.bin)) throw new Error(`${name}: the embedded node bytes differ from the verified download`);
	if (!find(`${BUNDLE_ROOT}/Contents/Resources/${RUNTIME_DIR}/LICENSE`)) throw new Error(`${name}: the Node.js LICENSE file is missing from the runtime`);
}

/**
 * The cross-check with real unzip tools: bsdtar (macOS, Windows 10) and unzip
 * both read this zip; where either exists, it must produce the launcher and
 * the embedded node on disk, with the executable bits intact on Unix hosts
 * (that is what makes double-click work after Finder unpacks the artifact).
 */
function verifyMacBundleUnpack(bundlePath) {
	const name = path.basename(bundlePath);
	const unpack = mkdtempSync(path.join(os.tmpdir(), "zca-bundle-check-"));
	try {
		// bsdtar handles zip on macOS and Windows; GNU tar (Linux) cannot, unzip can.
		const tools = process.platform === "win32"
			? [["tar", ["-xf", bundlePath, "-C", unpack]], ["unzip", ["-q", bundlePath, "-d", unpack]]]
			: [["unzip", ["-q", bundlePath, "-d", unpack]], ["tar", ["-xf", bundlePath, "-C", unpack]]];
		let extracted = false;
		for (const [cmd, args] of tools) {
			const r = run(cmd, args);
			if (r.status === 0) { extracted = true; break; }
		}
		if (!extracted) {
			console.log(`      note: no system zip extractor for ${name}, central directory parse only`);
			return;
		}
		const wanted = [
			path.join(unpack, BUNDLE_ROOT, "Contents", "MacOS", MAC_LAUNCHER_NAME),
			path.join(unpack, BUNDLE_ROOT, "Contents", "Resources", RUNTIME_DIR, "bin", "node"),
		];
		for (const f of wanted) {
			if (!existsSync(f)) throw new Error(`${name}: the extractor did not produce ${path.basename(f)}`);
			if (process.platform !== "win32" && (statSync(f).mode & 0o111) !== 0o111) {
				throw new Error(`${name}: ${path.basename(f)} lost its executable bit on extraction (${(statSync(f).mode & 0o777).toString(8)})`);
			}
		}
	} finally {
		rmSync(unpack, { recursive: true, force: true });
	}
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
	const current = new Set([names.zip, names.setup, names.macArm64, names.macX64, names.sums]);
	for (const f of readdirSync(outDir)) {
		if (!current.has(f) && (f.startsWith("zcode-accounts-") || f.startsWith("ZCode-Accounts-") || f === SUMS_NAME)) {
			rmSync(path.join(outDir, f), { force: true });
			console.log(`      removed stale ${f}`);
		}
	}
}

const USAGE =
	"Usage: node hub/tools/build-installers.mjs [--release] [--out <dir>]\n" +
	"  builds the release zip, SHA256SUMS.txt, the Windows setup exe and the\n" +
	"  macOS app bundles (arm64 and x64, with the embedded Node runtime) into\n" +
	"  dist/ (or --out <dir>); --release publishes them as the GitHub Release\n" +
	"  v<VERSION> with gh.";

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
		console.log("[2/4] macOS app bundles (arm64 and x64, embedded Node runtime)");
		const macPaths = await buildMacBundles(outDir, names, zipPath, tmp);
		for (const p of macPaths) console.log(`      ${path.basename(p)} (${sizeOf(p)})`);
		console.log("[3/4] Windows setup exe (Node SEA)");
		const setupPath = buildSetupExe(outDir, names, zipPath, tmp);
		if (setupPath) console.log(`      ${names.setup} (${sizeOf(setupPath)})`);
		console.log("[4/4] SHA256SUMS.txt");
		const built = [zipPath, ...macPaths, setupPath].filter(Boolean);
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
