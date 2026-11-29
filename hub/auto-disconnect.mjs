/**
 * auto-disconnect.mjs: the "disconnect, never remove" half of a used-up
 * account. When the "ZCode · Auto" switcher marks an account used up, it also
 * takes that account's own provider out of T3 Code, and puts it back once the
 * quota returns. The account itself is never touched: its folder and its
 * sign-in stay, so reconnecting is only a settings write, never a new sign-in.
 *
 * Which accounts were taken out automatically, and until when, is kept in
 * ~/.zcode-accounts/auto-disconnect.json as { "<account key>": ms epoch }.
 * Unlike used-up.json, entries survive their own time: "the wait is over" is
 * exactly what puts an account back in. A Connect or Disconnect pressed in the
 * app clears the entry first, so a choice made by hand is never undone here.
 *
 * sweepAutoDisconnect() is the shared worker: the app runs it after every
 * balance refresh, the switcher when a chat starts and when an account comes
 * back. It puts every waited-out account back in, finishes a disconnect whose
 * settings write lost a race (the account is still connected while its wait
 * runs), and drops the entry of an account that no longer exists.
 *
 * Writes are atomic (temp file + rename, like labels.mjs). Reads are tolerant:
 * a missing or corrupt file is {}. ZCA_AUTO_DISCONNECT_FILE overrides the path
 * (tests only).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectAccount, disconnectAccount, t3Status } from "./t3-connect.mjs";

export const AUTO_DISCONNECT_FILE =
	process.env.ZCA_AUTO_DISCONNECT_FILE || path.join(os.homedir(), ".zcode-accounts", "auto-disconnect.json");

const nameOf = (a, labels) => labels[a.key] || a.user?.name || a.key;

function writeMap(map) {
	const tmp = `${AUTO_DISCONNECT_FILE}.${process.pid}.tmp`;
	mkdirSync(path.dirname(AUTO_DISCONNECT_FILE), { recursive: true });
	writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", "utf8");
	renameSync(tmp, AUTO_DISCONNECT_FILE);
}

/** Every auto-disconnected account and when each comes back: { "<key>": ms }. */
export function readAutoDisconnected() {
	try {
		const map = JSON.parse(readFileSync(AUTO_DISCONNECT_FILE, "utf8"));
		if (!map || typeof map !== "object" || Array.isArray(map)) return {};
		const out = {};
		for (const [k, v] of Object.entries(map)) if (Number.isFinite(v)) out[k] = v;
		return out;
	} catch {
		return {};
	}
}

/** Remember that this account was taken out of T3 Code automatically, until `until` (ms). Returns the time stored. */
export function markAutoDisconnected(key, until, now = Date.now()) {
	const at = Number.isFinite(until) && until > now ? until : now;
	const map = readAutoDisconnected();
	map[key] = at;
	writeMap(map);
	return at;
}

/** Forget the automatic mark (the account is back, or the user decided by hand). False when there was none. */
export function clearAutoDisconnected(key) {
	const map = readAutoDisconnected();
	if (!(key in map)) return false;
	delete map[key];
	writeMap(map);
	return true;
}

/**
 * Bring T3 Code back in step with the marks:
 *   - a wait that ended: connect the account's provider again, named like the
 *     app's Connect button names it (nickname, else the account name), and
 *     drop the mark;
 *   - a wait still running but the account still connected: the earlier
 *     disconnect write lost its race, so finish it;
 *   - the account is gone from the list (removed, signed out): drop the mark.
 * An account that can't be probed right now (offline, signed out) or a
 * duplicate folder keeps its mark for a later sweep.
 *
 * accounts: probeAccounts() output; info: { bridge, zcodeBin, executable } as
 * connectAccount() wants them; log gets one { event: "t3-in" | "t3-out",
 * acct, name } per change. Returns { reconnected, disconnected, cleared }
 * (account keys, in the order they were handled).
 */
export function sweepAutoDisconnect({ accounts, labels = {}, info, log = () => {}, now = Date.now() }) {
	const out = { reconnected: [], disconnected: [], cleared: [] };
	for (const [key, until] of Object.entries(readAutoDisconnected())) {
		const a = accounts.find((x) => x.key === key);
		if (!a) {
			clearAutoDisconnected(key);
			out.cleared.push(key);
			continue;
		}
		const st = t3Status([a])[key];
		if (st.connected) {
			// Inside the wait it must have been our own write that lost its race:
			// a Connect in the app would have cleared the mark. After the wait the
			// account is already back in, so only the mark is left to drop.
			if (until > now) {
				try {
					disconnectAccount(a);
					out.disconnected.push(key);
					log({ event: "t3-out", acct: key, name: nameOf(a, labels) });
				} catch {}
			} else {
				clearAutoDisconnected(key);
				out.cleared.push(key);
			}
			continue;
		}
		if (until > now) continue;
		if (!a.ok || a.duplicateOf) continue;
		try {
			connectAccount(a, { displayName: `ZCode · ${nameOf(a, labels)}`, ...info });
			clearAutoDisconnected(key);
			out.reconnected.push(key);
			log({ event: "t3-in", acct: key, name: nameOf(a, labels) });
		} catch {}
	}
	return out;
}
