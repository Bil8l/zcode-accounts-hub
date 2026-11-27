# Creates or updates the "ZCode Accounts" shortcuts on the Desktop and in the
# Start menu, pointing at the launcher with this repo's original icon.
#
# Run it once after cloning or moving this repo:
#   powershell -ExecutionPolicy Bypass -File "<repo>\hub\install-shortcuts.ps1"
# (or right-click the file > Run with PowerShell). Safe to re-run: it overwrites
# the same two .lnk files in place.

$ErrorActionPreference = 'Stop'

# The script lives in <repo>\hub, so the repo root is its parent.
$hub  = $PSScriptRoot
$repo = Split-Path -Parent $hub

$vbs = Join-Path $hub 'ZCode Accounts.vbs'
$ico = Join-Path $hub 'static\icon.ico'
foreach ($f in @($vbs, $ico)) {
	if (-not (Test-Path -LiteralPath $f)) { throw "Missing file: $f" }
}

$shell = New-Object -ComObject WScript.Shell

$targets = @(
	[Environment]::GetFolderPath('Desktop'),
	(Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')
)

foreach ($dir in $targets) {
	$lnk = Join-Path $dir 'ZCode Accounts.lnk'
	$shortcut = $shell.CreateShortcut($lnk)
	$shortcut.TargetPath       = Join-Path $env:WINDIR 'System32\wscript.exe'
	$shortcut.Arguments       = '"' + $vbs + '"'
	$shortcut.WorkingDirectory = $hub
	$shortcut.IconLocation     = "$ico,0"
	$shortcut.Description      = 'ZCode Accounts - track the remaining quota of your ZCode accounts'
	$shortcut.Save()
	Write-Output "Saved: $lnk"
}

# Windows caches shortcut icons, so a freshly saved .lnk can still show the old
# picture until the cache is refreshed. ie4uinit.exe -show flushes it without a
# sign-out (on older Windows builds the flag was -ClearIconCache).
ie4uinit.exe -show
Write-Output 'Icon cache refreshed (ie4uinit.exe -show).'
