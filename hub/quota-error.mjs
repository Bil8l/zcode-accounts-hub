/**
 * quota-error.mjs: does a JSON-RPC error from the ZCode bridge mean "this
 * account's quota is used up"? The bridge ships its own classifier
 * (dist/quota/resume.js, classifyQuotaExhaustion), which knows every Z.AI
 * quota code and error shape; we use it. If a bridge update moves it, a
 * fallback reads the same quota codes from the error's data and message.
 *
 * loadQuotaClassifier(distDir) -> (error) => { resetAt? } | undefined
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Z.AI quota business codes (as listed by the bridge, quota/resume.js). */
const QUOTA_CODES = new Set(["1005", "1308", "1310", "1313", "1316", "1317", "1318", "1319", "1320", "1321", "2056", "20097", "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_usage_limit_exceeded", "exceeded_current_quota_error"]);
const BRACKET = /\[([\w]+)\]/g;

/** Fallback: a quota code anywhere in the error's data/cause, or in brackets in its message. */
export function fallbackClassify(error) {
	const seen = [];
	const visit = (v, depth) => {
		if (!v || typeof v !== "object" || depth > 3) return;
		seen.push(v);
		visit(v.data, depth + 1);
		visit(v.cause, depth + 1);
		visit(v.context, depth + 1);
	};
	visit(error, 0);
	for (const node of seen) {
		for (const k of ["providerCode", "code"]) if (QUOTA_CODES.has(String(node[k] ?? ""))) return {};
		for (const m of String(node.message ?? "").matchAll(BRACKET)) if (QUOTA_CODES.has(m[1])) return {};
	}
	return undefined;
}

export async function loadQuotaClassifier(distDir) {
	try {
		const mod = await import(pathToFileURL(path.join(distDir, "quota", "resume.js")).href);
		if (typeof mod.classifyQuotaExhaustion === "function") {
			// The bridge's verdict is final, a "no" included (e.g. a workflow stop it knows is not quota).
			return (error) => {
				try {
					return mod.classifyQuotaExhaustion(error);
				} catch {
					return fallbackClassify(error);
				}
			};
		}
	} catch {}
	return fallbackClassify;
}
