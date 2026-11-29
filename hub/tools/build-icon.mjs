#!/usr/bin/env node
/*
 * Builds hub/static/icon.ico and the PNG previews from hub/static/icon.svg.
 *
 * Plain Node, no npm installs: renders the SVG at 256x256 with headless
 * Microsoft Edge, then scales it down to every size with a small pure-Node PNG
 * codec + premultiplied area resampler (headless Edge is unreliable below ~48px
 * window sizes), and writes the Windows .ico by hand (ICONDIR + one
 * ICONDIRENTRY per size, PNG-compressed payload; width/height byte 0 = 256).
 *
 * Run: node hub\tools\build-icon.mjs
 */

import { spawnSync } from "node:child_process";
import { deflateSync, inflateSync } from "node:zlib";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const TOOLS = path.dirname(fileURLToPath(import.meta.url)); // hub/tools
const HUB = path.resolve(TOOLS, ".."); // hub
const STATIC = path.join(HUB, "static");
const PREVIEW = path.join(STATIC, "icon-preview");
const MASTER = path.join(STATIC, "icon.svg");

const SIZES = [16, 24, 32, 48, 64, 128, 256]; // must match icon.svg width/height
const RENDER_AT = 256; // headless Edge only behaves reliably at this size
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/* ---------- artwork ---------- */

// Sizes <= 32 use a hand-tuned variant: thicker bars with tighter gaps, no
// sheen (it turns to mud at 16 px), slightly squarer tile so it fills the
// corners. Derived from the master so the file stays the single source of truth.
function smallVariant(master) {
	return master
		.replace(/<radialGradient id="zca-sheen"[\s\S]*?<\/radialGradient>\s*/, "")
		.replace(/<rect x="16" y="16" width="224" height="224" rx="56" fill="url\(#zca-sheen\)" \/>\s*/, "")
		.replace(/rx="56"/g, 'rx="44"')
		.replace(
			/<g id="zca-bars">[\s\S]*?<\/g>/,
			[
				'<g id="zca-bars">',
				'<rect x="49" y="78" width="46" height="108" rx="16" fill="#43d68b"/>',
				'<rect x="105" y="114" width="46" height="72" rx="16" fill="#ffb838"/>',
				'<rect x="161" y="142" width="46" height="44" rx="16" fill="#f5544d"/>',
				"</g>",
			].join("\n  ")
		);
}

function setSvgSize(svg, size) {
	return svg.replace(/(<svg [^>]*?)width="\d+" height="\d+"/, `$1width="${size}" height="${size}"`);
}

/* ---------- edge rendering ---------- */

function findEdge() {
	const candidates = [
		"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
		"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
		path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Edge", "Application", "msedge.exe"),
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	].filter(Boolean);
	for (const c of candidates) if (existsSync(c)) return c;
	throw new Error("Microsoft Edge not found; install Edge or edit findEdge() in build-icon.mjs");
}

// Screenshots an HTML page at exactly width x height via headless Edge and a
// temporary profile. `transparent` keeps the background clear for icon PNGs.
function renderPage(edge, tmp, pageName, html, width, height, outPng, transparent) {
	const pagePath = path.join(tmp, pageName);
	writeFileSync(pagePath, html);
	const args = [
		"--headless=new",
		"--disable-gpu",
		"--no-first-run",
		"--no-default-browser-check",
		"--hide-crash-restore-bubble",
		"--disable-extensions",
		`--user-data-dir=${path.join(tmp, "profile")}`,
		`--screenshot=${outPng}`,
		`--window-size=${width},${height}`,
		transparent ? "--default-background-color=00000000" : "--default-background-color=ffffffff",
		pathToFileURL(pagePath).href,
	];
	const run = spawnSync(edge, args, { timeout: 90_000, windowsHide: true });
	if (run.error) throw new Error(`Edge failed to launch: ${run.error.message}`);
	if (run.status !== 0 || !existsSync(outPng)) {
		const err = run.stderr ? run.stderr.toString().trim() : `exit ${run.status}`;
		throw new Error(`Edge render failed (${pageName}): ${err}`);
	}
	return outPng;
}

function renderSvg(edge, tmp, svg, size, outPng) {
	const html = [
		"<!doctype html><html><head><meta charset='utf-8'>",
		"<style>html,body{margin:0;padding:0;border:0;background:transparent}</style>",
		"</head><body>",
		svg,
		"</body></html>",
	].join("");
	return renderPage(edge, tmp, `page-${size}.html`, html, size, size, outPng, true);
}

/* ---------- tiny PNG codec (RGBA, 8-bit, non-interlaced) ---------- */

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

// Decodes Edge's screenshots (RGB or RGBA, 8-bit, non-interlaced) into a flat
// RGBA pixel buffer.
function decodePng(buf) {
	if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error("not a PNG");
	let o = 8;
	let w = 0;
	let h = 0;
	let colorType = 0;
	const idat = [];
	while (o + 8 <= buf.length) {
		const len = buf.readUInt32BE(o);
		const type = buf.toString("latin1", o + 4, o + 8);
		const data = buf.subarray(o + 8, o + 8 + len);
		if (type === "IHDR") {
			w = data.readUInt32BE(0);
			h = data.readUInt32BE(4);
			if (data[8] !== 8) throw new Error(`unsupported PNG bit depth ${data[8]}`);
			colorType = data[9];
			if (colorType !== 6 && colorType !== 2) throw new Error(`unsupported PNG color type ${colorType}`);
			if (data[12] !== 0) throw new Error("unsupported PNG interlacing");
		} else if (type === "IDAT") {
			idat.push(data);
		} else if (type === "IEND") {
			break;
		}
		o += 12 + len;
	}
	const bpp = colorType === 6 ? 4 : 3;
	const stride = w * bpp;
	const raw = inflateSync(Buffer.concat(idat));
	if (raw.length !== (stride + 1) * h) throw new Error("PNG decompressed size mismatch");
	const px = Buffer.alloc(w * h * 4);
	const prev = Buffer.alloc(stride);
	const cur = Buffer.alloc(stride);
	for (let y = 0; y < h; y++) {
		const rowStart = y * (stride + 1);
		const filter = raw[rowStart];
		raw.copy(cur, 0, rowStart + 1, rowStart + 1 + stride);
		switch (filter) {
			case 0:
				break;
			case 1: // Sub
				for (let i = bpp; i < stride; i++) cur[i] = (cur[i] + cur[i - bpp]) & 0xff;
				break;
			case 2: // Up
				for (let i = 0; i < stride; i++) cur[i] = (cur[i] + prev[i]) & 0xff;
				break;
			case 3: // Average
				for (let i = 0; i < stride; i++) {
					const left = i >= bpp ? cur[i - bpp] : 0;
					cur[i] = (cur[i] + ((left + prev[i]) >> 1)) & 0xff;
				}
				break;
			case 4: // Paeth
				for (let i = 0; i < stride; i++) {
					const a = i >= bpp ? cur[i - bpp] : 0;
					cur[i] = (cur[i] + paeth(a, prev[i], i >= bpp ? prev[i - bpp] : 0)) & 0xff;
				}
				break;
			default:
				throw new Error(`bad PNG filter ${filter}`);
		}
		for (let x = 0; x < w; x++) {
			const si = x * bpp;
			const di = (y * w + x) * 4;
			px[di] = cur[si];
			px[di + 1] = cur[si + 1];
			px[di + 2] = cur[si + 2];
			px[di + 3] = bpp === 4 ? cur[si + 3] : 255;
		}
		cur.copy(prev); // prev must hold the unfiltered row
	}
	return { w, h, px };
}

// Area-average downscale; premultiplies alpha so transparent edges don't bleed.
function downscale(src, tw, th) {
	const { w: sw, h: sh, px } = src;
	const out = Buffer.alloc(tw * th * 4);
	for (let ty = 0; ty < th; ty++) {
		const y0 = (ty * sh) / th;
		const y1 = ((ty + 1) * sh) / th;
		for (let tx = 0; tx < tw; tx++) {
			const x0 = (tx * sw) / tw;
			const x1 = ((tx + 1) * sw) / tw;
			let r = 0;
			let g = 0;
			let b = 0;
			let a = 0;
			for (let sy = Math.floor(y0); sy < Math.min(sh, Math.ceil(y1)); sy++) {
				const covY = Math.min(y1, sy + 1) - Math.max(y0, sy);
				if (covY <= 0) continue;
				for (let sx = Math.floor(x0); sx < Math.min(sw, Math.ceil(x1)); sx++) {
					const covX = Math.min(x1, sx + 1) - Math.max(x0, sx);
					if (covX <= 0) continue;
					const cov = covX * covY;
					const i = (sy * sw + sx) * 4;
					const al = px[i + 3] / 255;
					r += px[i] * al * cov;
					g += px[i + 1] * al * cov;
					b += px[i + 2] * al * cov;
					a += al * cov;
				}
			}
			const di = (ty * tw + tx) * 4;
			out[di] = a > 0 ? Math.round(r / a) : 0;
			out[di + 1] = a > 0 ? Math.round(g / a) : 0;
			out[di + 2] = a > 0 ? Math.round(b / a) : 0;
			out[di + 3] = Math.round((a / (covArea(x0, x1, y0, y1))) * 255);
		}
	}
	return { w: tw, h: th, px: out };
}

function covArea(x0, x1, y0, y1) {
	return (x1 - x0) * (y1 - y0);
}

function encodePng(img) {
	const { w, h, px } = img;
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // color type: RGBA
	const stride = w * 4;
	const raw = Buffer.alloc((stride + 1) * h);
	for (let y = 0; y < h; y++) {
		px.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride); // filter 0
	}
	const chunk = (type, data) => {
		const out = Buffer.alloc(12 + data.length);
		out.writeUInt32BE(data.length, 0);
		out.write(type, 4, "latin1");
		data.copy(out, 8);
		out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
		return out;
	};
	return Buffer.concat([
		PNG_SIG,
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw, { level: 9 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/* ---------- ico assembly ---------- */

// ICONDIR (6 bytes) + one ICONDIRENTRY (16 bytes) per size + PNG payloads.
function buildIco(pngBySize) {
	let offset = 6 + SIZES.length * 16;
	const entries = SIZES.map((size) => {
		const png = pngBySize.get(size);
		if (!png) throw new Error(`missing rendered PNG for ${size}px`);
		const entry = { size, png, widthByte: size === 256 ? 0 : size, offset };
		offset += png.length;
		return entry;
	});
	const icondir = Buffer.alloc(6);
	icondir.writeUInt16LE(0, 0); // reserved
	icondir.writeUInt16LE(1, 2); // type: icon
	icondir.writeUInt16LE(entries.length, 4); // image count
	// the directory table is contiguous, all payloads follow it in order
	const dirs = [];
	for (const e of entries) {
		const dir = Buffer.alloc(16);
		dir.writeUInt8(e.widthByte, 0); // width, 0 = 256
		dir.writeUInt8(e.widthByte, 1); // height, 0 = 256
		dir.writeUInt8(0, 2); // palette color count (0 for PNG payloads)
		dir.writeUInt8(0, 3); // reserved
		dir.writeUInt16LE(1, 4); // color planes
		dir.writeUInt16LE(32, 6); // bits per pixel
		dir.writeUInt32LE(e.png.length, 8); // data size in bytes
		dir.writeUInt32LE(e.offset, 12); // data offset from file start
		dirs.push(dir);
	}
	return Buffer.concat([icondir, ...dirs, ...entries.map((e) => e.png)]);
}

// Re-reads a written .ico and checks the header, every entry's geometry,
// offset and payload signature, and that payload dims match the entry.
function verifyIco(buf, label) {
	const problems = [];
	if (buf.length < 6 + 16) problems.push("file too small");
	if (buf.readUInt16LE(0) !== 0) problems.push("header: reserved is not 0");
	if (buf.readUInt16LE(2) !== 1) problems.push("header: type is not 1 (icon)");
	const count = buf.readUInt16LE(4);
	if (count !== SIZES.length) problems.push(`header: count ${count} != ${SIZES.length}`);
	console.log(`  ${label}: ${buf.length} bytes, ${count} entries`);
	for (let i = 0; i < count; i++) {
		const o = 6 + i * 16;
		const widthByte = buf.readUInt8(o);
		const heightByte = buf.readUInt8(o + 1);
		const planes = buf.readUInt16LE(o + 4);
		const bits = buf.readUInt16LE(o + 6);
		const bytes = buf.readUInt32LE(o + 8);
		const off = buf.readUInt32LE(o + 12);
		const declared = widthByte === 0 ? 256 : widthByte;
		if (heightByte !== widthByte) problems.push(`entry ${i}: height ${heightByte} != width ${widthByte}`);
		if (off + bytes > buf.length) {
			problems.push(`entry ${i}: data runs past EOF`);
			continue;
		}
		const isPng = buf.subarray(off, off + 8).equals(PNG_SIG);
		let dims = "?";
		if (isPng) {
			const w = buf.readUInt32BE(off + 16); // IHDR width (after 8-byte sig + len + type)
			const h = buf.readUInt32BE(off + 20);
			dims = `${w}x${h}`;
			if (w !== declared || h !== declared) problems.push(`entry ${i}: payload ${w}x${h} != declared ${declared}`);
		} else {
			problems.push(`entry ${i}: payload does not start with the PNG signature`);
		}
		console.log(`  entry ${i}: ${declared}px, planes=${planes}, bits=${bits}, ${bytes}B @ ${off}, png=${isPng}, dims=${dims}`);
	}
	if (problems.length) throw new Error(`ICO verification failed:\n  - ${problems.join("\n  - ")}`);
	console.log("  ICO verification: OK");
}

/* ---------- previews ---------- */

// 16/32/256 on light and dark backgrounds; labels under each icon.
function renderSheet(edge, tmp, pngBySize, outPng) {
	const img = (size) => `data:image/png;base64,${pngBySize.get(size).toString("base64")}`;
	const cell = (size) => `<div class="cell"><img width="${size}" height="${size}" src="${img(size)}"><span>${size}</span></div>`;
	const row = (cls) => `<div class="row ${cls}">${[16, 32, 256].map(cell).join("")}</div>`;
	const html = [
		"<!doctype html><html><head><meta charset='utf-8'><style>",
		"html,body{margin:0;padding:0}",
		".row{display:flex;align-items:flex-end;gap:40px;padding:16px 28px 12px}",
		".light{background:#eef0f4}.dark{background:#1e222b}",
		".cell{display:flex;flex-direction:column;align-items:center;gap:10px;font:13px 'Segoe UI',sans-serif}",
		".light .cell{color:#666}.dark .cell{color:#9aa2b1}",
		"img{display:block}",
		"</style></head><body>",
		row("light"),
		row("dark"),
		"</body></html>",
	].join("");
	const rowH = 256 + 10 + 18 + 16 + 12; // icon + gap + label + paddings
	return renderPage(edge, tmp, "sheet.html", html, 440, rowH * 2 + 8, outPng, false);
}

/* ---------- main ---------- */

function main() {
	const edge = findEdge();
	const master = readFileSync(MASTER, "utf8");
	if (!/width="256" height="256"/.test(master)) {
		throw new Error('icon.svg must declare width="256" height="256"');
	}
	const tmp = mkdtempSync(path.join(os.tmpdir(), "zca-icon-"));
	try {
		const pngBySize = new Map();
		for (const size of SIZES) {
			// small sizes get the hand-tuned variant, rendered at a safe window
			// size and scaled down with proper area averaging
			const svg = setSvgSize(size <= 32 ? smallVariant(master) : master, RENDER_AT);
			const out = path.join(tmp, `render-${size}.png`);
			renderSvg(edge, tmp, svg, RENDER_AT, out);
			const img = decodePng(readFileSync(out));
			if (img.w !== RENDER_AT || img.h !== RENDER_AT) throw new Error(`render: got ${img.w}x${img.h}`);
			const scaled = size === RENDER_AT ? img : downscale(img, size, size);
			const png = size === RENDER_AT ? readFileSync(out) : encodePng(scaled);
			pngBySize.set(size, png);
			console.log(`rendered ${size}x${size} (${png.length}B, from ${RENDER_AT}px)`);
		}

		mkdirSync(STATIC, { recursive: true });
		const icoPath = path.join(STATIC, "icon.ico");
		writeFileSync(icoPath, buildIco(pngBySize));
		verifyIco(readFileSync(icoPath), "icon.ico");

		mkdirSync(PREVIEW, { recursive: true });
		for (const size of [16, 32, 256]) {
			writeFileSync(path.join(PREVIEW, `icon-${size}.png`), pngBySize.get(size));
		}
		renderSheet(edge, tmp, pngBySize, path.join(PREVIEW, "sheet.png"));

		console.log(`\nwrote ${icoPath}`);
		console.log(`wrote previews in ${PREVIEW}`);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

main();
