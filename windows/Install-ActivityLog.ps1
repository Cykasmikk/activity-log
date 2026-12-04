# Installs Activity Log for the current Windows user. No administrator rights needed.
#
#   Double-click Install.cmd, or run:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\Install-ActivityLog.ps1 [options]
#
#   -InstallDir <path>   where the program goes   (default %LOCALAPPDATA%\Programs\ActivityLog)
#   -DataDir <path>      where your sessions go   (default Documents\Activity Log; kept on uninstall)
#   -Port <n>            local viewer port        (default 3040)
#   -AutoStart           start in the background when you sign in
#   -NoShortcut          don't add a Start menu shortcut
#   -NoLaunch            don't open it when done
#   -Offline             don't download anything (Node.js and ffmpeg must already be installed)
#
# What it does: copies the app, downloads Node.js and ffmpeg into the install folder if this PC
# doesn't already have them (checked against their published SHA-256 sums), pre-downloads the
# screenpipe recorder, adds a Start menu shortcut and an entry in Settings > Apps for uninstalling.
# Nothing is written outside your user profile. -ExecutionPolicy Bypass only applies to this run.
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\ActivityLog'),
    [string]$DataDir = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Activity Log'),
    [int]$Port = 3040,
    [switch]$AutoStart,
    [switch]$NoShortcut,
    [switch]$NoLaunch,
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'               # Invoke-WebRequest is far faster without the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Bundle = $PSScriptRoot
$step = 0
function Step($msg) { $script:step++; Write-Host "[$script:step] $msg" -ForegroundColor Cyan }

if (-not (Test-Path (Join-Path $Bundle 'app\sp-viewer.mjs'))) { throw "Run this from the unzipped ActivityLog-windows folder (app\ is missing)." }
$InstallDir = [IO.Path]::GetFullPath($InstallDir); $DataDir = [IO.Path]::GetFullPath($DataDir)
Write-Host "Activity Log installer`n  program: $InstallDir`n  data:    $DataDir`n"
New-Item -ItemType Directory -Force -Path $InstallDir, $DataDir | Out-Null
$tmp = Join-Path $env:TEMP "activitylog-setup-$PID"; New-Item -ItemType Directory -Force -Path $tmp | Out-Null

function Get-Verified($url, $file, $sha256) {
    Invoke-WebRequest -UseBasicParsing $url -OutFile $file
    $got = (Get-FileHash $file -Algorithm SHA256).Hash
    if ($got -ne $sha256.ToUpper()) { Remove-Item $file -Force; throw "Checksum mismatch for $url" }
}

try {
    # ---- stop a running copy (upgrade)
    $launcher = Join-Path $InstallDir 'app\ActivityLog.ps1'
    if (Test-Path $launcher) { Step 'Stopping the running copy'; & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -Stop | Out-Null }

    # ---- Node.js
    Step 'Node.js'
    $nodeOk = $false
    $sys = Get-Command node -ErrorAction SilentlyContinue
    if ($sys) { $v = (& $sys.Source -v) -replace '^v', ''; $nodeOk = [version]$v -ge [version]'20.0' }
    if ($nodeOk) { Write-Host "    using the installed Node.js $v" }
    elseif (Test-Path (Join-Path $InstallDir 'node\node.exe')) { Write-Host '    using the bundled copy from a previous install' }
    elseif ($Offline) { throw 'Node.js 20+ is required (-Offline was given, so it was not downloaded).' }
    else {
        $rel = (Invoke-RestMethod 'https://nodejs.org/dist/index.json') | Where-Object { $_.lts -and $_.files -contains 'win-x64-zip' -and $_.version -like 'v22.*' } | Select-Object -First 1
        $name = "node-$($rel.version)-win-x64"
        Write-Host "    downloading Node.js $($rel.version) (about 30 MB)"
        $sums = (Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$($rel.version)/SHASUMS256.txt").Content
        $sha = ([regex]::Match($sums, "([a-f0-9]{64})\s+$name\.zip")).Groups[1].Value
        Get-Verified "https://nodejs.org/dist/$($rel.version)/$name.zip" "$tmp\node.zip" $sha
        Expand-Archive "$tmp\node.zip" $tmp -Force
        Remove-Item (Join-Path $InstallDir 'node') -Recurse -Force -ErrorAction SilentlyContinue
        Move-Item (Join-Path $tmp $name) (Join-Path $InstallDir 'node')
    }

    # ---- ffmpeg (the recorder needs it to store screen video)
    Step 'ffmpeg'
    $ff = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if (-not $ff) { $ff = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if ($ff) { Write-Host "    using $((@($ff.Source, $ff.FullName) | Where-Object { $_ })[0])" }
    elseif (Test-Path (Join-Path $InstallDir 'ffmpeg\bin\ffmpeg.exe')) { Write-Host '    using the bundled copy from a previous install' }
    elseif ($Offline) { Write-Warning 'ffmpeg not found; recording will not work until it is installed (winget install Gyan.FFmpeg.Essentials).' }
    else {
        Write-Host '    downloading ffmpeg essentials (about 100 MB)'
        $base = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
        $sha = ((Invoke-WebRequest -UseBasicParsing "$base.sha256").Content -split '\s+')[0]
        Get-Verified $base "$tmp\ffmpeg.zip" $sha
        Expand-Archive "$tmp\ffmpeg.zip" "$tmp\ffmpeg" -Force
        $bin = Get-ChildItem "$tmp\ffmpeg" -Recurse -Filter ffmpeg.exe | Select-Object -First 1
        Remove-Item (Join-Path $InstallDir 'ffmpeg') -Recurse -Force -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir 'ffmpeg\bin') | Out-Null
        Copy-Item (Join-Path $bin.DirectoryName '*') (Join-Path $InstallDir 'ffmpeg\bin') -Recurse
    }

    # ---- the app (keeps your window choices from a previous install)
    Step 'Copying Activity Log'
    $appDir = Join-Path $InstallDir 'app'
    $keep = Join-Path $appDir 'focus-apps.txt'; $saved = if (Test-Path $keep) { Get-Content $keep -Raw } else { $null }
    Remove-Item $appDir -Recurse -Force -ErrorAction SilentlyContinue
    Copy-Item (Join-Path $Bundle 'app') $appDir -Recurse
    if ($saved) { Set-Content $keep $saved -NoNewline }
    Copy-Item (Join-Path $Bundle 'Uninstall-ActivityLog.ps1') $InstallDir -Force
    Get-ChildItem $InstallDir -Recurse -File -Include *.ps1, *.mjs, *.js | Unblock-File
    @{ port = $Port; dataDir = $DataDir } | ConvertTo-Json | Set-Content (Join-Path $InstallDir 'config.json') -Encoding UTF8

    # ---- the recorder: fetch it now so the first Start isn't a long wait
    Step 'Recorder (screenpipe)'
    foreach ($d in @((Join-Path $InstallDir 'node'), (Join-Path $InstallDir 'ffmpeg\bin'))) { if (Test-Path $d) { $env:PATH = "$d;$env:PATH" } }
    if ($Offline) { Write-Host '    skipped (-Offline); it downloads on first Start' }
    else {
        Write-Host '    downloading (can take a few minutes the first time)'
        $env:SCREENPIPE_NO_REMINDERS = '1'
        & npx.cmd -y screenpipe@latest --version 2>&1 | Select-Object -Last 1 | ForEach-Object { Write-Host "    $_" }
        if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not fetch the recorder now; it will download on first Start.' }
    }

    # ---- Start menu, Settings > Apps, sign-in
    $ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $run = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`""
    $icon = Join-Path $appDir 'app.ico'
    $lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Activity Log.lnk'
    if (-not $NoShortcut) {
        Step 'Start menu shortcut'
        $sh = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
        $sh.TargetPath = $ps; $sh.Arguments = $run; $sh.WorkingDirectory = $appDir; $sh.IconLocation = $icon
        $sh.Description = 'A private log of what you do on this PC'; $sh.WindowStyle = 7; $sh.Save()
    }
    $un = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ActivityLog'
    New-Item $un -Force | Out-Null
    $size = [int]((Get-ChildItem $InstallDir -Recurse -File | Measure-Object Length -Sum).Sum / 1KB)
    $props = @{ DisplayName = 'Activity Log'; DisplayIcon = $icon; InstallLocation = $InstallDir; Publisher = 'Activity Log (local)';
        DisplayVersion = $(if (Test-Path (Join-Path $appDir 'VERSION')) { (Get-Content (Join-Path $appDir 'VERSION') -Raw).Trim() } else { '0.1.0' })
        UninstallString = "`"$ps`" -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $InstallDir 'Uninstall-ActivityLog.ps1')`"" }
    foreach ($k in $props.Keys) { Set-ItemProperty $un $k $props[$k] }
    Set-ItemProperty $un EstimatedSize $size -Type DWord; Set-ItemProperty $un NoModify 1 -Type DWord; Set-ItemProperty $un NoRepair 1 -Type DWord
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    if ($AutoStart) { Step 'Start at sign-in'; Set-ItemProperty $runKey 'ActivityLog' "`"$ps`" $run -NoBrowser" }
    else { Remove-ItemProperty $runKey 'ActivityLog' -ErrorAction SilentlyContinue }

    Write-Host "`nInstalled. Open 'Activity Log' from the Start menu$(if ($NoShortcut) { " (or run $launcher)" })." -ForegroundColor Green
    Write-Host "Sessions are saved in $DataDir. Uninstall from Settings > Apps, or run $(Join-Path $InstallDir 'Uninstall-ActivityLog.ps1')."
    if (-not $NoLaunch) { & $ps -NoProfile -ExecutionPolicy Bypass -File $launcher }
} finally {
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
