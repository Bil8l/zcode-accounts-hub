/**
 * used-up.mjs: accounts the Z.AI gateway turned away for quota, and until
 * when, in ~/.zcode-accounts/used-up.json as { "<account key>": ms epoch }.
 * Written by the "ZCode · Auto" switcher when a chat's account runs out, read
 * by every new Auto chat so none of them starts on it before then.
 *
 * Writes are atomic (temp file + rename, like labels.mjs). Reads are tolerant:
 * a missing or corrupt file is {}, and entries already past are dropped.
 * ZCA_USED_UP_FILE overrides the path (tests only).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const USED_UP_FILE = process.env.ZCA_USED_UP_FILE || path.join(os.homedir(), ".zcode-accounts", "used-up.json");
/** With no reset time from the gateway, try the account again after this long. */
export const DEFAULT_WAIT_MS = 60 * 60_000;

export function readUsedUp(now = Date.now()) {
	try {
		const map = JSON.parse(readFileSync(USED_UP_FILE, "utf8"));
		if (!map || typeof map !== "object" || Array.isArray(map)) return {};
		const out = {};
		for (const [k, v] of Object.entries(map)) if (Number.isFinite(v) && v > now) out[k] = v;
		return out;
	} catch {
		return {};
	}
}

/** Mark one account used up until `until` (ms), or DEFAULT_WAIT_MS from now. Returns the time stored. */
export function markUsedUp(key, until, now = Date.now()) {
	const at = Number.isFinite(until) && until > now ? until : now + DEFAULT_WAIT_MS;
	const map = readUsedUp(now);
	map[key] = at;
	const tmp = `${USED_UP_FILE}.${process.pid}.tmp`;
	mkdirSync(path.dirname(USED_UP_FILE), { recursive: true });
	writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", "utf8");
	renameSync(tmp, USED_UP_FILE);
	return at;
}
