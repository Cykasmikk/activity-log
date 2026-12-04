# Activity Log launcher (installed app). Starts the local viewer if it isn't running and opens it.
#   ActivityLog.ps1              start (if needed) and open the window
#   ActivityLog.ps1 -NoBrowser   start in the background only (used at sign-in)
#   ActivityLog.ps1 -Stop        stop recording and the viewer
# Runs as the signed-in user; never needs administrator rights.
param([switch]$NoBrowser, [switch]$Stop)

$ErrorActionPreference = 'Stop'
$App = $PSScriptRoot                                   # ...\ActivityLog\app
$Root = Split-Path -Parent $App                        # ...\ActivityLog
$cfg = @{ port = 3040; dataDir = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Activity Log') }
$cfgFile = Join-Path $Root 'config.json'
if (Test-Path $cfgFile) { (Get-Content $cfgFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $cfg[$_.Name] = $_.Value } }
$port = [int]$cfg.port
$url = "http://localhost:$port/"

# bundled tools first on PATH (this process and everything it starts)
foreach ($d in @((Join-Path $Root 'node'), (Join-Path $Root 'ffmpeg\bin'))) { if (Test-Path $d) { $env:PATH = "$d;$env:PATH" } }
if (Test-Path (Join-Path $Root 'ffmpeg\bin\ffmpeg.exe')) { $env:SP_FFMPEG_DIR = Join-Path $Root 'ffmpeg\bin' }
$env:SP_APP_DATA = $cfg.dataDir
$env:SP_FLAVOUR = 'windows'
$env:SP_FEATURE_ASK = '0'                              # no AI model in the installed app yet
$env:SP_VIEWER_PORT = "$port"
New-Item -ItemType Directory -Force -Path $cfg.dataDir, (Join-Path $cfg.dataDir 'logs') | Out-Null

function Get-Viewer {
    $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { Get-CimInstance Win32_Process -Filter "ProcessId = $($c.OwningProcess)" -ErrorAction SilentlyContinue }
}

if ($Stop) {
    & (Join-Path $App 'stop-screenpipe.ps1') | Out-Null
    $v = Get-Viewer
    if ($v -and $v.CommandLine -match 'sp-viewer\.mjs') { Stop-Process -Id $v.ProcessId -Force; Write-Host 'Activity Log stopped.' }
    elseif ($v) { Write-Warning "Port $port is used by another program ($($v.Name)); left it alone." }
    else { Write-Host 'Activity Log was not running.' }
    exit 0
}

$v = Get-Viewer
if ($v -and $v.CommandLine -notmatch 'sp-viewer\.mjs') {
    throw "Port $port is already used by $($v.Name). Change ""port"" in $cfgFile and start again."
}
if (-not $v) {
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) { throw 'Node.js not found. Run Install-ActivityLog.ps1 again.' }
    $logs = Join-Path $cfg.dataDir 'logs'
    Start-Process -FilePath $node -ArgumentList 'sp-viewer.mjs' -WorkingDirectory $App -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $logs 'viewer.log') -RedirectStandardError (Join-Path $logs 'viewer.err.log')
    $ok = $false
    for ($i = 0; $i -lt 40 -and -not $ok; $i++) {
        Start-Sleep -Milliseconds 250
        try { $null = Invoke-WebRequest -UseBasicParsing "${url}api/status" -TimeoutSec 2; $ok = $true } catch {}
    }
    if (-not $ok) { throw "The viewer didn't start. See $(Join-Path $logs 'viewer.err.log')" }
}

if (-not $NoBrowser) {
    # Its own window (no tabs or address bar). Edge ships with Windows; Chrome if that's the default.
    $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
    $chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
    $progId = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction SilentlyContinue).ProgId
    $browser = if ($progId -match 'Chrome' -and $chrome) { $chrome } elseif ($edge) { $edge } else { $chrome }
    if ($browser) { Start-Process -FilePath $browser -ArgumentList "--app=$url" }
    else { Start-Process $url }
}
