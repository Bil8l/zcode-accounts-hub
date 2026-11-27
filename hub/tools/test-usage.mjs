/**
 * test-usage.mjs: checks lastUsed() in usage.mjs on hand-made histories.
 * Usage: node hub/tools/test-usage.mjs   (exit code 0 = all passed)
 */
import { lastUsed } from "../usage.mjs";

const NOW = Date.UTC(2026, 10, 27, 15, 0, 0);
const MIN = 60_000;
let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};
const at = (m) => NOW - m * MIN;

// A 300M balance losing 40k tokens in the last minute: invisible as a rounded %, visible raw.
let u = lastUsed({ "a|b1": [[at(3), 299_990_000], [at(2), 299_990_000], [at(1), 299_950_000]] }, NOW).a;
check("a small drop at the latest reading is 'in use'", u?.inUse === true && u.at === at(1), JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(40), 100], [at(25), 90], [at(10), 90], [at(1), 90]] }, NOW).a;
check("an older drop gives 'last used' at that reading, not in use", u?.inUse === false && u.at === at(25) && !u.approx, JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(30), 50], [at(20), 100], [at(1), 100]] }, NOW).a;
check("a rise (refill) is not use", u === undefined, JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(300), 100], [at(1), 80]] }, NOW).a;
check("a drop across a long gap (window closed) is approximate, never 'in use'", u?.approx === true && u.inUse === false && u.at === at(150.5), JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(30), 100], [at(20), 90]], "a|b2": [[at(30), 100], [at(20), 100], [at(1), 100]] }, NOW).a;
check("a drop 20 min ago is 'last used', not in use", u?.inUse === false && u.at === at(20), JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(5), 100], [at(4), 90], [at(3), 90], [at(2), 90], [at(1), 90]] }, NOW).a;
check("a pause between chat turns keeps it 'in use' for 5 min", u?.inUse === true && u.at === at(4), JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(3), 100], [at(2), 100], [at(1), 100]], "a|b2": [[at(3), 50], [at(2), 50], [at(1), 49]] }, NOW).a;
check("any balance dropping marks the account in use", u?.inUse === true, JSON.stringify(u));

const both = lastUsed({ "a|b1": [[at(2), 10], [at(1), 9]], "b|b1": [[at(2), 10], [at(1), 8]], "c|b1": [[at(2), 10], [at(1), 10]] }, NOW);
check("several accounts can be in use at once", both.a?.inUse && both.b?.inUse && !both.c, JSON.stringify(both));

u = lastUsed({ "a|b1": [[at(40), 10], [at(30), 9]] }, NOW).a;
check("a drop at the latest reading 30 min ago is no longer 'in use'", u?.inUse === false && u.at === at(30), JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(3), 100, 1000], [at(2), 60, 500], [at(1), 60, 500]] }, NOW).a;
check("a drop while the total changed (plan change) is not use", u === undefined, JSON.stringify(u));

u = lastUsed({ "a|b1": [[at(3), 100, 1000], [at(2), 60, 500], [at(1), 50, 500]] }, NOW).a;
check("use after a plan change still counts", u?.inUse === true && u.at === at(1), JSON.stringify(u));

check("keys with '|' in the account name still split on the last one", lastUsed({ "x|y|b1": [[at(2), 10], [at(1), 9]] }, NOW)["x|y"]?.inUse === true);

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} usage checks passed.`);
process.exitCode = failures.length ? 1 : 0;
