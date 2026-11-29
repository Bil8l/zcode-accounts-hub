@echo off
rem Installs the ZCode Accounts app on Windows: checks node, downloads the
rem newest release from GitHub, installs the bridge, patches it, creates the
rem Desktop and Start menu shortcuts and starts the app. For a private repo it
rem asks once for a GitHub token that can read it (or set ZCA_GITHUB_TOKEN to
rem skip the prompt). Re-running it updates the app; accounts and settings in
rem %USERPROFILE%\.zcode-accounts are kept.
setlocal
set "SELF=%~f0"
set "PS1=%TEMP%\Install-ZCode-Accounts.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-Content -LiteralPath $env:SELF -Raw; $i = $c.IndexOf('<#PS1#>'); $j = $c.LastIndexOf('#PS1END#>'); Set-Content -LiteralPath $env:PS1 -Value $c.Substring($i + 7, $j - $i - 7) -Encoding UTF8"
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%"
set "EC=%ERRORLEVEL%"
del "%PS1%" >nul 2>&1
echo.
echo You can close this window.
pause
exit /b %EC%
<#PS1#>
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = "Bil8l/zcode-accounts-hub"
$Install = Join-Path $env:LOCALAPPDATA "Programs\ZCodeAccounts"

function Fail($msg) {
	Write-Host ""
	Write-Host $msg -ForegroundColor Yellow
	exit 1
}

Write-Host "ZCode Accounts installer"
Write-Host ""

# 1. node, where installers put it
$node = Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue
$onPath = [bool]$node
if (-not $node) {
	foreach ($c in @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
		if (Test-Path $c) { $node = $c; break }
	}
}
if (-not $node) {
	Start-Process "https://nodejs.org"
	Fail "node was not found. Install Node.js from https://nodejs.org (the LTS installer), then run this file again."
}
Write-Host "Using node: $node"
if (-not $onPath) {
	Write-Host "WARNING: node is installed but not on PATH. The shortcuts may not find it;" -ForegroundColor Yellow
	Write-Host "reinstall Node.js with the installer's default options if the app does not start." -ForegroundColor Yellow
}
$npm = Join-Path (Split-Path $node -Parent) "npm.cmd"

# 2. the newest release tag (a private repo answers 404 without a token)
$token = $env:ZCA_GITHUB_TOKEN
$tag = $null
try { $tag = (Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest" -TimeoutSec 20).tag_name } catch {}
if (-not $tag) {
	Write-Host ""
	Write-Host "The release list is not reachable anonymously: the repo is private, so the"
	Write-Host "installer needs a GitHub token that can read it (Contents: read)."
	Write-Host "Create one at https://github.com/settings/tokens; it is kept in memory only,"
	Write-Host "never written anywhere. You can also set ZCA_GITHUB_TOKEN to skip this prompt."
	if (-not $token) { $token = Read-Host "GitHub token" }
	if (-not $token) { Fail "No token given, aborting." }
	try {
		$tag = (Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest" -TimeoutSec 20 -Headers @{ Authorization = "Bearer $token" }).tag_name
	} catch {
		Fail "The token did not work (or GitHub is unreachable). Check the token and try again."
	}
}
Write-Host "Installing release $tag"

# 3. download and unpack (the API tarball works for public and private repos)
$tmp = Join-Path $env:TEMP ("zca-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
$tgz = Join-Path $tmp "src.tar.gz"
$hdr = @{}
if ($token) { $hdr = @{ Authorization = "Bearer $token" } }
try {
	Invoke-WebRequest "https://api.github.com/repos/$Repo/tarball/$tag" -OutFile $tgz -TimeoutSec 300 -Headers $hdr -UseBasicParsing
} catch {
	Fail "The download failed. Check your internet connection and try again."
}
tar -xzf $tgz -C $tmp
if ($LASTEXITCODE -ne 0) { Fail "Unpacking failed (tar.exe is missing; it ships with Windows 10 1803 and newer)." }
$src = Get-ChildItem $tmp -Directory | Select-Object -First 1
if (-not $src -or -not (Test-Path (Join-Path $src.FullName "hub"))) { Fail "Unexpected archive layout." }

# 4. replace the previous copy (data lives elsewhere, in ~\.zcode-accounts)
if (Test-Path $Install) { Remove-Item $Install -Recurse -Force }
New-Item -ItemType Directory -Path $Install -Force | Out-Null
Copy-Item (Join-Path $src.FullName "*") $Install -Recurse -Force
Remove-Item $tmp -Recurse -Force

# 5. the bridge, unless it is already installed
$bridgeOk = Test-Path (Join-Path $env:APPDATA "npm\node_modules\zcode-acp-server\dist\index.js")
if (-not $bridgeOk) {
	Write-Host ""
	Write-Host "Installing the bridge (zcode-acp-server), this can take a minute..."
	& $npm install -g zcode-acp-server
	if ($LASTEXITCODE -ne 0) {
		Write-Host "WARNING: the bridge did not install. The app will show what is missing;" -ForegroundColor Yellow
		Write-Host "then run this in a terminal: npm install -g zcode-acp-server" -ForegroundColor Yellow
	}
}

# 6. bridge patches (best effort: they abort by themselves when the anchor moved)
Push-Location $Install
try { & $node patch-zcode-acp-server.mjs } catch {}
Pop-Location

# 7. the Desktop and Start menu shortcuts (the repo's own script, repo icon)
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Install "hub\install-shortcuts.ps1")

# 8. start it
Write-Host ""
Write-Host "Installed at $Install. Starting the app..."
Start-Process wscript.exe -ArgumentList ('"' + (Join-Path $Install "hub\ZCode Accounts.vbs") + '"')
Write-Host "Done. Shortcuts are on the Desktop and in the Start menu."
Write-Host "To start it at every sign-in, open the app's settings and turn on Start with Windows."
#PS1END#>
