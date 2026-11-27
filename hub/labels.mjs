/**
 * labels.mjs — account nicknames, stored in ~/.zcode-accounts/labels.json as
 * { "<account key>": "<nickname>" }.
 *
 * Writes are atomic: the whole map goes to labels.json.<pid>.tmp in the same
 * folder and is renamed over the target, so a crash mid-write can never leave
 * a half-written file (or a .tmp) behind. Reads are tolerant: a missing or
 * corrupt file is just {} — the next write replaces it with a valid map.
 *
 * Nicknames are trimmed, whitespace-collapsed, stripped of control characters
 * and capped at 40 characters; an empty nickname removes the entry.
 * ZCA_LABELS_FILE overrides the file path (used by tests, never in production).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const LABELS_FILE = process.env.ZCA_LABELS_FILE || path.join(os.homedir(), ".zcode-accounts", "labels.json");
export const MAX_LABEL = 40;

/** Normalize a nickname: returns the clean name, or null when it is empty (→ remove). */
export function normalizeLabel(raw) {
	const s = String(raw ?? "")
		.replace(/[\u0000-\u001f\u007f]/g, "") // control characters
		.replace(/\s+/g, " ")
		.trim();
	return [...s].slice(0, MAX_LABEL).join("").trimEnd() || null;
}

/** All nicknames; a missing, corrupt or wrong-shaped file reads as {}. */
export function readLabels() {
	try {
		const map = JSON.parse(readFileSync(LABELS_FILE, "utf8"));
		if (!map || typeof map !== "object" || Array.isArray(map)) return {};
		const out = {};
		for (const [k, v] of Object.entries(map)) if (typeof v === "string" && v) out[k] = v;
		return out;
	} catch {
		return {};
	}
}

/** One account's nickname, or null when it has none. */
export function readLabel(key) {
	return readLabels()[key] ?? null;
}

/** Set (or clear, when the normalized name is empty) one nickname. Returns the saved name or null. */
export function setLabel(key, raw) {
	const name = normalizeLabel(raw);
	const map = readLabels();
	if (name) map[key] = name;
	else delete map[key];
	const tmp = `${LABELS_FILE}.${process.pid}.tmp`;
	mkdirSync(path.dirname(LABELS_FILE), { recursive: true });
	writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", "utf8");
	renameSync(tmp, LABELS_FILE);
	return name;
}
