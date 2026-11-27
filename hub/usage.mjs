/**
 * usage.mjs: when each account was last used, read from the raw token counts
 * in usage-history.ndjson (one sample per balance per refresh).
 *
 * An account counts as used when any of its balances went down between two
 * readings. Token counts are compared raw: as a percentage, one chat turn on a
 * 300M-token balance rounds away. A rise is a refill, not use.
 *
 * lastUsed(samplesByKey, now) -> { [accountKey]: { at, approx, inUse } }
 *   samplesByKey: { "<account>|<balance id>": [[ms, remainingTokens, totalTokens], ...] }
 *                 (balance ids never contain "|", so the last one splits the key)
 *   A drop while the total changed is a plan change, not use, and is skipped.
 *   at      ms when the drop was seen. If the two readings are more than
 *           GAP_MS apart (the window was closed meanwhile), it's the midpoint
 *           and approx is true.
 *   inUse   the drop is exact (not approx) and at most ACTIVE_MS old. A chat
 *           pauses between turns, so one flat refresh doesn't end "in use".
 */
export const GAP_MS = 15 * 60_000;
export const ACTIVE_MS = 5 * 60_000;

export function lastUsed(samplesByKey, now = Date.now()) {
	const found = {};
	for (const [key, raw] of Object.entries(samplesByKey)) {
		const acct = key.slice(0, key.lastIndexOf("|"));
		const pts = raw.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])).sort((a, b) => a[0] - b[0]);
		for (let i = pts.length - 1; i > 0; i--) {
			if (pts[i][1] >= pts[i - 1][1]) continue;
			if (pts[i][2] !== undefined && pts[i][2] !== pts[i - 1][2]) continue; // total changed: plan change, not use
			const end = pts[i][0];
			const gap = end - pts[i - 1][0];
			const approx = gap > GAP_MS;
			const at = approx ? Math.round(end - gap / 2) : end;
			if (!found[acct] || at > found[acct].at) found[acct] = { at, approx };
			break;
		}
	}
	const out = {};
	for (const [acct, u] of Object.entries(found)) out[acct] = { ...u, inUse: !u.approx && now - u.at <= ACTIVE_MS };
	return out;
}
