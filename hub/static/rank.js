/**
 * rank.js: which account to use next, "use it or lose it". Shared by the
 * app's front end (classic script, no imports) and Node (loaded with
 * vm.runInThisContext), so the automatic account switching planned next can
 * pick accounts by the same rule the window shows.
 * Sets globalThis.zcaRank = { useKey, compareUse, nextUp }.
 *
 * The rule, in order:
 *   1. Only accounts that can take work: signed in, not a duplicate folder,
 *      some balance with tokens left.
 *   2. The one-time grant that ends soonest first. Using the grant that ends
 *      first, then the next, wastes the fewest tokens; ranking by "most at
 *      risk" can let a smaller grant that ends sooner expire unused.
 *      Daily plans don't count here: the app's "expire unused" hint covers
 *      one-time grants only.
 *   3. Then more tokens that would expire unused at the current pace.
 *   4. Then the highest % left.
 *
 * zcaRank.useKey(account, atRisk, now)
 *   account: one /api/accounts entry ({ ok, duplicateOf, balances: [{ period,
 *            remaining, total, expiresAt (seconds) }] }).
 *   atRisk:  tokens of its grants that would expire unused (the app's
 *            expiringTokens; 0 when unknown). Passed in so this file stays
 *            free of the forecast and its history.
 *   now:     ms epoch (defaults to Date.now()).
 *   Returns { usable, endsAt (ms, or null when no grant with tokens left has
 *   an end ahead), atRisk, frac (best share left, -1 without balances) }.
 *
 * zcaRank.compareUse(x, y): sort comparator over two useKey results.
 * zcaRank.nextUp(pairs): the item of the best usable [item, key] pair, or null.
 */
(function () {
	"use strict";

	/** Share left, 0 to 1; a balance with no readable count counts as empty, so the order never sees NaN. */
	const share = (b) => (!Number.isFinite(b?.remaining) ? 0 : b.total > 0 ? Math.max(0, Math.min(1, b.remaining / b.total)) : b.remaining > 0 ? 1 : 0);

	function useKey(account, atRisk, now) {
		now = now ?? Date.now();
		const balances = Array.isArray(account?.balances) ? account.balances : [];
		const left = balances.filter((b) => b && b.remaining > 0);
		const usable = !!account?.ok && !account.duplicateOf && left.length > 0;
		let endsAt = null;
		for (const b of left) {
			if (b.period !== "one_time") continue;
			const end = Number.isFinite(b.expiresAt) ? b.expiresAt * 1000 : NaN;
			if (end > now && (endsAt === null || end < endsAt)) endsAt = end;
		}
		return {
			usable,
			endsAt,
			atRisk: Number.isFinite(atRisk) && atRisk > 0 ? atRisk : 0,
			frac: balances.length ? Math.max(...balances.map(share)) : -1,
		};
	}

	function compareUse(x, y) {
		if (x.usable !== y.usable) return x.usable ? -1 : 1;
		if (x.endsAt !== y.endsAt) {
			if (x.endsAt === null) return 1;
			if (y.endsAt === null) return -1;
			return x.endsAt - y.endsAt;
		}
		return y.atRisk - x.atRisk || y.frac - x.frac;
	}

	function nextUp(pairs) {
		let best = null;
		for (const pair of pairs) {
			if (!pair[1].usable) continue;
			if (!best || compareUse(pair[1], best[1]) < 0) best = pair;
		}
		return best ? best[0] : null;
	}

	globalThis.zcaRank = { useKey, compareUse, nextUp };
})();
