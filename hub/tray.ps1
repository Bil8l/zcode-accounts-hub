# tray.ps1: the ZCode Accounts icon in the Windows tray.
#
# Started by accounts-app.mjs as a child process with a pipe on stdin and
# stdout. Talks back on stdout, one word per line: "open" (left click, or Open
# in the menu, when no app window is open to restore) and "quit".
# It hides its icon and exits when stdin closes: the app ending it on purpose,
# or the app's process dying (the OS closes the pipe), so no dead icon is left.
#
#   powershell -STA -NoProfile -File tray.ps1 -ParentPid <pid> -Icon <path.ico>
param(
	[Parameter(Mandatory = $true)][int]$ParentPid,
	[Parameter(Mandatory = $true)][string]$Icon
)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class ZcaTrayWin {
	private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

	[DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
	[DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
	[DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
	[DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int cmd);
	[DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
	[DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
	[DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
	[DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
	[DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
	[DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
	[DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

	private const int SW_SHOW = 5;
	private const int SW_RESTORE = 9;
	private const uint WM_NULL = 0x0000;
	private const uint WM_CLOSE = 0x0010;

	public static IntPtr[] FindAppWindows(string exactTitle) {
		var list = new List<IntPtr>();
		EnumWindows((h, l) => {
			if (!IsWindowVisible(h)) return true;
			var sb = new StringBuilder(256);
			if (GetWindowText(h, sb, sb.Capacity) <= 0) return true;
			if (string.Equals(sb.ToString(), exactTitle, StringComparison.OrdinalIgnoreCase)) {
				list.Add(h);
			}
			return true;
		}, IntPtr.Zero);
		return list.ToArray();
	}

	public static IntPtr FindAppWindow(string exactTitle) {
		var list = FindAppWindows(exactTitle);
		return list.Length > 0 ? list[0] : IntPtr.Zero;
	}

	public static void FocusWindow(IntPtr hwnd) {
		if (hwnd == IntPtr.Zero) return;
		ShowWindow(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
		IntPtr fg = GetForegroundWindow();
		uint fgPid;
		uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
		uint curTid = GetCurrentThreadId();
		bool attached = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);
		try {
			BringWindowToTop(hwnd);
			SetForegroundWindow(hwnd);
		} finally {
			if (attached) AttachThreadInput(curTid, fgTid, false);
		}
	}

	public static void CloseAppWindows(string exactTitle) {
		foreach (var h in FindAppWindows(exactTitle)) {
			PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
		}
	}

	public static void PrepareMenu(IntPtr hostHwnd) {
		if (hostHwnd != IntPtr.Zero) SetForegroundWindow(hostHwnd);
	}

	public static void FinishMenu(IntPtr hostHwnd) {
		if (hostHwnd != IntPtr.Zero) PostMessage(hostHwnd, WM_NULL, IntPtr.Zero, IntPtr.Zero);
	}
}
"@

function Send([string]$word) {
	[Console]::Out.WriteLine($word)
	[Console]::Out.Flush()
}

$script:stopped = $false
$appContext = New-Object System.Windows.Forms.ApplicationContext

# Hidden message window so right-click menus take foreground focus cleanly and
# close right away when you click outside or press Esc.
$hostForm = New-Object System.Windows.Forms.Form
$hostForm.ShowInTaskbar = $false
$hostForm.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
$hostForm.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
$hostForm.Opacity = 0
$hostForm.Size = New-Object System.Drawing.Size(0, 0)
$hostHandle = $hostForm.Handle

function Stop-Tray {
	if ($script:stopped) { return }
	$script:stopped = $true
	try { $watch.Stop() } catch {}
	try { $tray.Visible = $false; $tray.Dispose() } catch {}
	try { $menu.Dispose() } catch {}
	try { $hostForm.Dispose() } catch {}
	$appContext.ExitThread()
}

# Bring an open app window forward (restoring it if minimized); ask the app for a new one if none is open.
function Open-App {
	$hwnd = [ZcaTrayWin]::FindAppWindow('ZCode Accounts')
	if ($hwnd -ne [IntPtr]::Zero) {
		[ZcaTrayWin]::FocusWindow($hwnd)
	} else {
		Send 'open'
	}
}

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = New-Object System.Drawing.Icon($Icon)
$tray.Text = 'ZCode Accounts'

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('Open')
$open.Font = New-Object System.Drawing.Font($open.Font, [System.Drawing.FontStyle]::Bold)
[void]$menu.Items.Add('-')
$quit = $menu.Items.Add('Quit')
$open.add_Click({ Open-App })
$quit.add_Click({
	[ZcaTrayWin]::CloseAppWindows('ZCode Accounts')
	Send 'quit'
	Stop-Tray
})

# Show the menu manually after SetForegroundWindow so Windows 11 taskbar and
# overflow flyout clicks always receive focus and dismiss cleanly outside.
$tray.add_MouseUp({
	param($s, $e)
	if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
		Open-App
	} elseif ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
		[ZcaTrayWin]::PrepareMenu($hostHandle)
		$menu.Show([System.Windows.Forms.Cursor]::Position)
		[ZcaTrayWin]::FinishMenu($hostHandle)
	}
})
$tray.Visible = $true

# stdin read in the background: it completes with 0 bytes (or fails) once the pipe closes.
$stdin = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 64
$script:pending = $stdin.ReadAsync($buffer, 0, $buffer.Length)
$parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
$watch = New-Object System.Windows.Forms.Timer
$watch.Interval = 300
$watch.add_Tick({
	if ($script:pending.IsCompleted) {
		if ($script:pending.IsFaulted -or $script:pending.Result -le 0) { Stop-Tray; return }
		$script:pending = $stdin.ReadAsync($buffer, 0, $buffer.Length)
	}
	# Backup for a pipe that never reports closing.
	if (-not $parent -or $parent.HasExited) { Stop-Tray }
})
$watch.Start()

[System.Windows.Forms.Application]::Run($appContext)
Stop-Tray
