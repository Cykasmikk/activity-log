# Starts the screenpipe recorder (CLI) on Windows in the background.
# Data:   %USERPROFILE%\.screenpipe   (log: %USERPROFILE%\.screenpipe\recorder.log)
# API:    http://localhost:3030  (bound to 127.0.0.1 only)
# LLM:    Ollama from ../docker-compose.yml at http://localhost:11434
# Stop:   .\stop-screenpipe.ps1
#
# Focus mode (record only some apps):
#   .\start-screenpipe.ps1 -OnlyApps chrome            # this run only
#   put one app per line in focus-apps.txt             # default for every start (incl. the viewer's Start button)
#   .\start-screenpipe.ps1 -AllApps                    # ignore focus-apps.txt for this run
# In focus mode the mic/system audio is OFF (it isn't tied to an app); add -KeepAudio to keep it.
# Matching is case-insensitive "contains" on the app name OR window title.

param(
    [string[]]$OnlyApps,
    [switch]$AllApps,
    [switch]$KeepAudio,
    [switch]$RecordTyping,   # store typed text (screenpipe's default is OFF: it would include passwords)
    [switch]$DryRun          # apply settings + print the command, but don't start recording
)

$ErrorActionPreference = 'Stop'

if (Get-Process screenpipe -ErrorAction SilentlyContinue) {
    Write-Host 'screenpipe is already running.'; exit 0
}

$dataDir = Join-Path $env:USERPROFILE '.screenpipe'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$log = Join-Path $dataDir 'recorder.log'

$env:SCREENPIPE_NO_REMINDERS = '1'

# ffmpeg comes from `winget install Gyan.FFmpeg.Essentials` (screenpipe's own
# auto-download mirror is extremely slow). Make sure it is on PATH.
# The installed app (Install-ActivityLog.ps1) may bring its own copy instead.
if ($env:SP_FFMPEG_DIR -and (Test-Path (Join-Path $env:SP_FFMPEG_DIR 'ffmpeg.exe'))) { $env:PATH = "$env:SP_FFMPEG_DIR;$env:PATH" }
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    $ff = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($ff) { $env:PATH = "$($ff.DirectoryName);$env:PATH" }
    else { Write-Warning 'ffmpeg not found; run: winget install Gyan.FFmpeg.Essentials' }
}

$spArgs = @(
    '-y', 'screenpipe@latest', 'record',
    '--disable-telemetry',
    # disk: drop media (mp4/wav/jpeg) after 14 days, keep the searchable text
    '--retention-days', '14',
    '--retention-mode', 'media',
    # audio: parakeet is the light default ASR; skip music noise
    '--audio-transcription-engine', 'parakeet',
    '--filter-music',
    # privacy: never record password managers (incognito is skipped by default)
    '--ignored-windows', '1Password',
    '--ignored-windows', 'Bitwarden',
    '--ignored-windows', 'KeePass',
    '--ignored-windows', '"Credential Manager"',  # Start-Process needs embedded quotes for spaces
    # the activity-log viewer itself (its tab title carries this marker): recording yourself
    # reading your own log would feed the log forever
    '--ignored-windows', 'sp-viewer'
)
$spArgs += if ($RecordTyping) { '--disable-keyboard-capture=false' } else { '--disable-keyboard-capture=true' }

# ---- focus mode
$focusFile = Join-Path $PSScriptRoot 'focus-apps.txt'
if (-not $OnlyApps -and -not $AllApps -and (Test-Path $focusFile)) {
    $OnlyApps = Get-Content $focusFile | ForEach-Object { ($_ -replace '#.*$', '').Trim() } | Where-Object { $_ }
}
if ($AllApps) { $OnlyApps = @() }
# `-File` passes "-OnlyApps chrome,discord" as one string; accept commas too.
$OnlyApps = @($OnlyApps | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$audioOff = [bool]($OnlyApps.Count -and -not $KeepAudio)
if ($OnlyApps.Count) {
    # Unscoped include = global whitelist: only windows whose app or title contains one of these are captured.
    foreach ($app in $OnlyApps) { $spArgs += @('--included-windows', "`"$app`"") }
    if ($audioOff) { $spArgs += '--disable-audio' }
    # The include list only decides WHEN a frame is taken; by default the screenshot (and its OCR)
    # still covers the whole desktop, i.e. every other window visible next to Chrome. Black out
    # everything outside the focused window.
    $spArgs += '--focused-window-screenshots=true'
} else {
    $spArgs += '--focused-window-screenshots=false'
}

# screenpipe PERSISTS recording flags in store.bin and reuses them on later runs, so a
# Chrome-only run would otherwise stick (and keep audio off) after switching back to
# all apps. Write this run's choice into the saved settings before starting.
$store = Join-Path $dataDir 'store.bin'
if (Test-Path $store) {
    $env:SP_STORE = $store
    $env:SP_INCLUDE = $OnlyApps -join "`n"    # newline-separated; parsed by the node snippet below
    $env:SP_AUDIO_OFF = if ($audioOff) { '1' } else { '0' }
    $env:SP_FOCUS = if ($OnlyApps.Count) { '1' } else { '0' }
    $env:SP_TYPING = if ($RecordTyping) { '1' } else { '0' }
    node -e @'
const fs = require('fs'), p = process.env.SP_STORE;
const d = JSON.parse(fs.readFileSync(p, 'utf8'));
d.settings ??= {};
d.settings.includedWindows = (process.env.SP_INCLUDE || '').split('\n').map((s) => s.trim()).filter(Boolean);
d.settings.disableAudio = process.env.SP_AUDIO_OFF === '1';
d.settings.focusedWindowScreenshots = process.env.SP_FOCUS === '1';
d.settings.disableKeyboardCapture = process.env.SP_TYPING !== '1';
const ign = new Set(d.settings.ignoredWindows ?? []); ign.add('sp-viewer'); d.settings.ignoredWindows = [...ign];
fs.writeFileSync(p + '.tmp', JSON.stringify(d, null, 2)); fs.renameSync(p + '.tmp', p);
'@
    if ($LASTEXITCODE -ne 0) { Write-Warning 'could not update saved screenpipe settings (store.bin)' }
}

if ($DryRun) {
    Write-Host "DRY RUN (not starting): npx $($spArgs -join ' ')"
    exit 0
}

Start-Process -FilePath 'npx.cmd' -ArgumentList $spArgs -WindowStyle Hidden `
    -RedirectStandardOutput $log -RedirectStandardError "$log.err"

$mode = if ($OnlyApps.Count) { "FOCUS: only $($OnlyApps -join ', ')$(if ($audioOff) { ' (audio off)' })" } else { 'all apps' }
Write-Host "screenpipe starting ($mode); log: $log"
