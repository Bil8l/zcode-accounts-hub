# tray.ps1: the ZCode Accounts icon in the Windows tray.
#
# Started by accounts-app.mjs as a child process. Talks back on stdout, one
# word per line: "open" (left click, or Open in the menu) and "quit". Exits by
# itself when the app's process is gone, so a crash never leaves a dead icon.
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

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = New-Object System.Drawing.Icon($Icon)
$tray.Text = 'ZCode Accounts'

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('Open')
$open.Font = New-Object System.Drawing.Font($open.Font, [System.Drawing.FontStyle]::Bold)
[void]$menu.Items.Add('-')
$quit = $menu.Items.Add('Quit')
$open.add_Click({ Send 'open' })
$quit.add_Click({
	Send 'quit'
	$tray.Visible = $false
	[System.Windows.Forms.Application]::Exit()
})
$tray.ContextMenuStrip = $menu
$tray.add_MouseClick({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Send 'open' } })
$tray.Visible = $true

# The app is gone (quit, crash, killed): take the icon down with it.
$watch = New-Object System.Windows.Forms.Timer
$watch.Interval = 2000
$watch.add_Tick({
	if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) {
		$tray.Visible = $false
		[System.Windows.Forms.Application]::Exit()
	}
})
$watch.Start()

[System.Windows.Forms.Application]::Run()
$tray.Dispose()
