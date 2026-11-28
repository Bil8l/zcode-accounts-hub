/**
 * test-tray.mjs: verifies tray.ps1 left-click, right-click menu, minimized
 * window restore, exact-title matching, Quit closing the app window, and clean
 * exit when stdin closes.
 * Usage: node hub/tools/test-tray.mjs   (exit code 0 = all passed)
 */
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TRAY = path.join(HUB, "tray.ps1");
const ICON = path.join(HUB, "static", "icon.ico");

let passed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
	if (cond) { passed++; console.log("ok  -", name); }
	else { failures.push(name); console.log("FAIL", name, extra); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startTray() {
	const out = [];
	let err = "";
	const proc = spawn("powershell.exe", [
		"-STA", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
		"-File", TRAY, "-ParentPid", String(process.pid), "-Icon", ICON,
	], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
	let buf = "";
	proc.stdout.on("data", (d) => {
		buf += d;
		for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
			const w = buf.slice(0, i).trim();
			if (w) out.push(w);
		}
	});
	proc.stderr.on("data", (d) => (err += d));
	const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
	return { proc, out, getErr: () => err, exited };
}

function psRun(script) {
	return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).trim();
}

function pokeTray(pid, downMsg, upMsg) {
	return psRun(`
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class P {
	public delegate bool E(IntPtr h, IntPtr l);
	[DllImport("user32.dll")] public static extern bool EnumWindows(E cb, IntPtr l);
	[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
	[DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int m);
	[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
	public static int Go(int target, uint d, uint u) {
		int sent = 0;
		EnumWindows((h, l) => {
			uint p; GetWindowThreadProcessId(h, out p);
			if ((int)p == target) {
				var cb = new StringBuilder(256); GetClassName(h, cb, 256);
				if (cb.ToString().Contains("WindowsForms10.Window.0.")) {
					PostMessage(h, 0x0800, IntPtr.Zero, (IntPtr)d);
					PostMessage(h, 0x0800, IntPtr.Zero, (IntPtr)u);
					sent++;
				}
			}
			return true;
		}, IntPtr.Zero);
		return sent;
	}
}
"@
[P]::Go(${pid}, ${downMsg}, ${upMsg})
`);
}

function visibleMenuWindows(pid) {
	return Number(psRun(`
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class M {
	public delegate bool E(IntPtr h, IntPtr l);
	[DllImport("user32.dll")] public static extern bool EnumWindows(E cb, IntPtr l);
	[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
	[DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int m);
	[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
	public static int Count(int target) {
		int n = 0;
		EnumWindows((h, l) => {
			uint p; GetWindowThreadProcessId(h, out p);
			if ((int)p == target && IsWindowVisible(h)) {
				var cb = new StringBuilder(256); GetClassName(h, cb, 256);
				if (cb.ToString().Contains("WindowsForms10.Window.20808")) n++;
			}
			return true;
		}, IntPtr.Zero);
		return n;
	}
}
"@
[M]::Count(${pid})
`));
}

function spawnDummyWindow(title, minimized) {
	const proc = spawn("powershell.exe", ["-STA", "-NoProfile", "-NonInteractive", "-Command", `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.Form
$f.Text = '${title}'
$f.Width = 240; $f.Height = 160
$f.WindowState = [System.Windows.Forms.FormWindowState]::${minimized ? "Minimized" : "Normal"}
$f.add_Shown({ [Console]::Out.WriteLine("READY:" + $f.Handle.ToInt64()); [Console]::Out.Flush() })
$f.add_Resize({ [Console]::Out.WriteLine("STATE:" + $f.WindowState); [Console]::Out.Flush() })
[System.Windows.Forms.Application]::Run($f)
[Console]::Out.WriteLine("CLOSED"); [Console]::Out.Flush()
`], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
	const events = [];
	let resolveReady;
	const ready = new Promise((r) => (resolveReady = r));
	const closed = new Promise((r) => proc.on("exit", (code) => r(code)));
	let buf = "";
	proc.stdout.on("data", (d) => {
		buf += d;
		for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
			const line = buf.slice(0, i).trim();
			if (!line) continue;
			events.push(line);
			if (line.startsWith("READY:")) resolveReady(line);
		}
	});
	return { proc, events, ready, closed };
}

const tray = startTray();
let prefixWin = null;
let appWin = null;
try {
	// Wait until NotifyIcon's hidden window is registered.
	let ready = false;
	for (let i = 0; i < 30; i++) {
		if (Number(pokeTray(tray.proc.pid, 0x0200, 0x0200)) > 0) { ready = true; break; }
		await sleep(200);
	}
	check("tray helper starts and registers NotifyIcon window", ready, tray.getErr());

	// 1. Left-click with no window sends "open".
	pokeTray(tray.proc.pid, 0x0201, 0x0202);
	await sleep(300);
	check("left-click sends 'open' when no app window exists", tray.out.length === 1 && tray.out[0] === "open", JSON.stringify(tray.out));

	// 2. Prefix-only window ("ZCode Accounts - Other") must NOT trick Open-App.
	prefixWin = spawnDummyWindow("ZCode Accounts - Other", false);
	await prefixWin.ready;
	pokeTray(tray.proc.pid, 0x0201, 0x0202);
	await sleep(300);
	check("prefix-only title does not suppress 'open'", tray.out.length === 2 && tray.out[1] === "open", JSON.stringify(tray.out));
	prefixWin.proc.kill();
	prefixWin = null;

	// 3. Minimized exact-title window ("ZCode Accounts") gets restored instead of sending "open".
	appWin = spawnDummyWindow("ZCode Accounts", true);
	await appWin.ready;
	await sleep(150);
	pokeTray(tray.proc.pid, 0x0201, 0x0202);
	await sleep(400);
	check("left-click restores minimized 'ZCode Accounts' window without spawning a duplicate",
		tray.out.length === 2 && appWin.events.includes("STATE:Normal"),
		JSON.stringify({ out: tray.out, events: appWin.events }));

	// 4. Right-click shows the ContextMenuStrip visibly.
	pokeTray(tray.proc.pid, 0x0204, 0x0205);
	await sleep(400);
	check("right-click opens visible context menu", visibleMenuWindows(tray.proc.pid) >= 1);

	// 5. Closing stdin ends tray cleanly with zero stderr.
	tray.proc.stdin.end();
	const code = await Promise.race([tray.exited, sleep(3000).then(() => -1)]);
	check("closing stdin exits tray cleanly (code 0)", code === 0, `code=${code}`);
	check("no stderr errors from tray.ps1", tray.getErr().trim() === "", tray.getErr());

	// 6. CloseAppWindows via Quit closes an open 'ZCode Accounts' window.
	const quitCheck = psRun(`
. {
	$src = Get-Content '${TRAY}' -Raw
	$m = [regex]::Match($src, '(?s)Add-Type @"(.+?)"@')
	Add-Type $m.Groups[1].Value
	[ZcaTrayWin]::CloseAppWindows('ZCode Accounts')
}
`);
	const appCode = await Promise.race([appWin.closed, sleep(3000).then(() => -1)]);
	check("Quit closes open 'ZCode Accounts' window", appCode === 0 && appWin.events.includes("CLOSED"), JSON.stringify({ appCode, events: appWin.events, quitCheck }));
	appWin = null;
} finally {
	try { tray.proc.kill(); } catch {}
	try { prefixWin?.proc.kill(); } catch {}
	try { appWin?.proc.kill(); } catch {}
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nAll ${passed} tray checks passed.`);
process.exitCode = failures.length ? 1 : 0;
