/**
 * test-sign-in.mjs: the sign-in lifecycle of the real app, end to end, with a
 * stub CLI standing in for zcode.cjs (the ZCODE_BIN override, see paths.mjs).
 *
 * Checked here:
 *   - warm + start: a standby is adopted, the authorize link appears, the
 *     status stays waiting, and a second start returns the same session
 *   - cancel: the CLI is stopped and the acct folder is removed
 *   - a CLI that exits non-zero: failed, with the CLI's error line shown
 *   - a CLI that exits 0 without writing its login: failed ("ended without a
 *     login"), never the old false "Added" with nothing added
 *   - a sign-in nobody finishes: the wait ends by itself (timeout) and the
 *     folder goes, instead of holding the CLI and folder forever
 *   - every step lands in the action log (start, link, open, cancel, exit,
 *     failed, timeout), so a report of "sign-in doesn't work" can be diagnosed
 *     after the fact
 *
 * The app runs non-demo against throwaway roots (ZCA_ACCOUNTS_ROOT,
 * ZCA_MAIN_TREE, ZCA_SETTINGS_FILE, ZCA_LABELS_FILE) with ZCA_NO_BROWSER=1, so
 * nothing real is touched and no browser opens. ZCA_LOGIN_WAIT_MS shortens the
 * timeout for the timeout scenario.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.dirname(HERE);
const APP = path.join(HUB, "accounts-app.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
function check(desc, cond, detail = "") {
	if (cond) passed++;
	else failures.push(`${desc}${detail ? ` | ${detail}` : ""}`);
	console.log(`${cond ? "ok " : "NOT OK"} - ${desc}${cond || !detail ? "" : ` | ${detail}`}`);
}

/* ---------- the stub CLI ---------- */

const STUB_URL = "https://chat.z.ai/api/oauth/authorize?client_id=stub&redirect_uri=https://zcode.z.ai/api/v1/oauth/cli/callback/zai&state=stub&response_type=code";
const STUB = path.join(mkdtempSync(path.join(tmpdir(), "zca-signin-stub-")), "stub-zcode.cjs");
writeFileSync(
	STUB,
	[
		`const mode = process.env.ZCA_STUB_MODE ?? "hang";`,
		`const out = "Open this URL to sign in:\\n${STUB_URL}\\n";`,
		`if (mode === "fail") { process.stdout.write(out, () => { process.stderr.write("Error: stub says no\\n", () => process.exit(3)); }); }`,
		`else if (mode === "done") { process.stdout.write(out, () => process.exit(0)); }`,
		`else { process.stdout.write(out, () => { setInterval(() => {}, 1000); const bye = setTimeout(() => process.exit(0), 90_000); bye.unref(); }); }`,
	].join("\n"),
);

/* ---------- app + api helpers ---------- */

function startApp({ port, root, stubMode, loginWaitMs }) {
	const env = {
		...process.env,
		ZCA_PORT: String(port),
		ZCA_ACCOUNTS_ROOT: root,
		ZCA_MAIN_TREE: path.join(root, "main-tree"),
		ZCA_SETTINGS_FILE: path.join(root, "settings.json"),
		ZCA_LABELS_FILE: path.join(root, "labels.json"),
		ZCA_NO_BROWSER: "1",
		ZCODE_BIN: STUB,
		ZCA_STUB_MODE: stubMode,
	};
	if (loginWaitMs) env.ZCA_LOGIN_WAIT_MS = String(loginWaitMs);
	const app = spawn(process.execPath, [APP, "--no-open"], { env, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
	return app;
}

async function pageToken(port) {
	const t0 = Date.now();
	while (Date.now() - t0 < 10_000) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/`);
			if (res.ok) {
				const m = (await res.text()).match(/ZCA_TOKEN = "([0-9a-f]+)"/);
				if (m) return m[1];
			}
		} catch {}
		await sleep(150);
	}
	return null;
}

async function api(port, token, method, route) {
	const res = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { "x-app-token": token } });
	return { code: res.status, body: await res.json().catch(() => null) };
}

async function waitFor(fn, desc, timeoutMs = 8000) {
	const t0 = Date.now();
	while (Date.now() - t0 < timeoutMs) {
		const v = await fn();
		if (v) return v;
		await sleep(150);
	}
	return null;
}

/** A fresh root per scenario keeps the action-log assertions unambiguous. */
function freshRoot() {
	return mkdtempSync(path.join(tmpdir(), "zca-signin-run-"));
}

function acctFolders(root) {
	try {
		return readdirSync(root).filter((n) => n.startsWith("acct-"));
	} catch {
		return [];
	}
}

function actionLog(root) {
	try {
		return readFileSync(path.join(root, "actions.log"), "utf8");
	} catch {
		return "";
	}
}

/* ---------- scenarios ---------- */

const BASE_PORT = 47900 + Math.floor(Math.random() * 60);

// 1. warm + start + reuse + cancel
{
	const port = BASE_PORT + 1;
	const root = freshRoot();
	const app = startApp({ port, root, stubMode: "hang" });
	try {
		const token = await pageToken(port);
		check("the app boots against the throwaway root", !!token);
		const warm = await api(port, token, "POST", "/api/login/warm");
		check("warm returns ok and the browser label", warm.code === 200 && warm.body?.ok === true && !!warm.body?.browser?.name, JSON.stringify(warm.body));
		const s1 = await api(port, token, "POST", "/api/login/start");
		check("start adopts the standby and reports waiting", s1.body?.state === "waiting", JSON.stringify(s1.body));
		const ready = await waitFor(async () => {
			const r = await api(port, token, "GET", "/api/login/status");
			return r.body?.url ? r.body : null;
		}, "the authorize link");
		check("the authorize link appears", String(ready?.url ?? "").startsWith("https://chat.z.ai/api/oauth/authorize"), JSON.stringify(ready));
		check("the message says where it would have opened", String(ready?.message ?? "").startsWith("Opened in "), JSON.stringify(ready?.message));
		const s2 = await api(port, token, "POST", "/api/login/start");
		check("a second start returns the same waiting session, not a new one", s2.body?.state === "waiting" && s2.body?.url === ready?.url, JSON.stringify(s2.body));
		const status = await api(port, token, "GET", "/api/login/status");
		check("status keeps reporting the waiting session", status.body?.state === "waiting" && status.body?.url === ready?.url);
		const cancel = await api(port, token, "POST", "/api/login/cancel");
		check("cancel answers cancelled", cancel.body?.state === "cancelled", JSON.stringify(cancel.body));
		const gone = await waitFor(() => acctFolders(root).length === 0 ? true : null, "the acct folder to be removed");
		check("cancel removes the acct folder", gone === true, JSON.stringify(acctFolders(root)));
		const log = actionLog(root);
		check("the action log holds the lifecycle: start, link, open, cancel", ["sign-in     start", "sign-in     link", "sign-in     open (", "sign-in     cancel"].every((line) => log.includes(line)), JSON.stringify(log.split("\n").filter((l) => l.includes("sign-in"))));
	} finally {
		app.kill();
	}
}

// 2. a CLI that exits non-zero
{
	const port = BASE_PORT + 2;
	const root = freshRoot();
	const app = startApp({ port, root, stubMode: "fail" });
	try {
		const token = await pageToken(port);
		await api(port, token, "POST", "/api/login/start");
		const s = await waitFor(async () => {
			const r = await api(port, token, "GET", "/api/login/status");
			return r.body?.state === "failed" ? r.body : null;
		}, "the failed state");
		check("a failing CLI ends as failed, with its error line", s?.state === "failed" && String(s?.message ?? "").includes("stub says no"), JSON.stringify(s));
		const gone = await waitFor(() => acctFolders(root).length === 0 ? true : null, "the acct folder to be removed");
		check("the failed attempt removes the acct folder", gone === true);
		check("the action log records the exit code and the error", actionLog(root).includes("sign-in     failed (exit 3)"));
	} finally {
		app.kill();
	}
}

// 3. a CLI that exits 0 without writing its login (the old false "Added")
{
	const port = BASE_PORT + 3;
	const root = freshRoot();
	const app = startApp({ port, root, stubMode: "done" });
	try {
		const token = await pageToken(port);
		await api(port, token, "POST", "/api/login/start");
		const s = await waitFor(async () => {
			const r = await api(port, token, "GET", "/api/login/status");
			return r.body?.state !== "waiting" ? r.body : null;
		}, "the session to end");
		check("an exit 0 without credentials is reported failed, not Added", s?.state === "failed" && String(s?.message ?? "").includes("ended without a login"), JSON.stringify(s));
		const gone = await waitFor(() => acctFolders(root).length === 0 ? true : null, "the acct folder to be removed");
		check("that failed attempt removes the acct folder too", gone === true);
		check("the action log records the missing login", actionLog(root).includes("sign-in     failed (no credentials after exit 0)"));
	} finally {
		app.kill();
	}
}

// 4. a sign-in nobody finishes ends by itself
{
	const port = BASE_PORT + 4;
	const root = freshRoot();
	const app = startApp({ port, root, stubMode: "hang", loginWaitMs: 1200 });
	try {
		const token = await pageToken(port);
		await api(port, token, "POST", "/api/login/start");
		const s = await waitFor(async () => {
			const r = await api(port, token, "GET", "/api/login/status");
			return r.body?.state === "failed" ? r.body : null;
		}, "the timeout");
		check("an unfinished sign-in times out into a clear failed state", s?.state === "failed" && String(s?.message ?? "").includes("didn't finish"), JSON.stringify(s));
		const gone = await waitFor(() => acctFolders(root).length === 0 ? true : null, "the acct folder to be removed");
		check("the timeout removes the acct folder", gone === true);
		check("the action log records the timeout", actionLog(root).includes("sign-in     timeout"));
	} finally {
		app.kill();
	}
}

rmSync(path.dirname(STUB), { recursive: true, force: true });

console.log(failures.length ? `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}` : `\nAll ${passed} sign-in checks passed.`);
process.exitCode = failures.length ? 1 : 0;
