# tray.ps1: the ZCode Accounts icon in the Windows tray.
#
# Started by accounts-app.mjs as a child process with a pipe on stdin and
# stdout. Talks back on stdout, one word per line: "open" (left click, or Open
# in the menu, when no app window could be brought forward) and "quit".
# It hides its icon and exits when stdin closes: the app ending it on purpose,
# or the app's process dying (the OS closes the pipe), so no dead icon is left.
#
#   powershell -STA -NoProfile -File tray.ps1 -ParentPid <pid> -Icon <path.ico>
param(
	[Parameter(Mandatory = $true)][int]$ParentPid,
	[Parameter(Mandatory = $true)][string]$Icon
)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

function Send([string]$word) {
	[Console]::Out.WriteLine($word)
	[Console]::Out.Flush()
}
function Stop-Tray {
	$tray.Visible = $false
	[System.Windows.Forms.Application]::Exit()
}
# Bring an open app window forward; only ask the app for a new one when there is none.
$shell = New-Object -ComObject WScript.Shell
function Open-App {
	if (-not $shell.AppActivate('ZCode Accounts')) { Send 'open' }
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
$quit.add_Click({ Send 'quit'; Stop-Tray })
$tray.ContextMenuStrip = $menu
$tray.add_MouseClick({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Open-App } })
$tray.Visible = $true

# stdin read in the background: it completes with 0 bytes (or fails) once the pipe closes.
$stdin = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 64
$pending = $stdin.ReadAsync($buffer, 0, $buffer.Length)
$parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
$watch = New-Object System.Windows.Forms.Timer
$watch.Interval = 300
$watch.add_Tick({
	if ($pending.IsCompleted) {
		if ($pending.IsFaulted -or $pending.Result -le 0) { Stop-Tray; return }
		$pending = $stdin.ReadAsync($buffer, 0, $buffer.Length)
	}
	# Backup for a pipe that never reports closing.
	if (-not $parent -or $parent.HasExited) { Stop-Tray }
})
$watch.Start()

[System.Windows.Forms.Application]::Run()
$tray.Dispose()
