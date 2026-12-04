# Removes Activity Log for the current user. Your sessions are KEPT unless you add -RemoveData.
#   -RemoveData           also delete your sessions folder (Documents\Activity Log by default)
#   -RemoveRecorderData   also delete the recorder's own database and videos (%USERPROFILE%\.screenpipe)
param([switch]$RemoveData, [switch]$RemoveRecorderData)

$ErrorActionPreference = 'Continue'
$Root = $PSScriptRoot
$cfg = Get-Content (Join-Path $Root 'config.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
$launcher = Join-Path $Root 'app\ActivityLog.ps1'
if (Test-Path $launcher) { & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -Stop | Out-Null }

Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Activity Log.lnk') -ErrorAction SilentlyContinue
Remove-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' 'ActivityLog' -ErrorAction SilentlyContinue
Remove-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ActivityLog' -Recurse -ErrorAction SilentlyContinue

if ($RemoveData -and $cfg.dataDir -and (Test-Path $cfg.dataDir)) { Remove-Item $cfg.dataDir -Recurse -Force; Write-Host "Deleted your sessions in $($cfg.dataDir)." }
elseif ($cfg.dataDir) { Write-Host "Your sessions are still in $($cfg.dataDir)." }
if ($RemoveRecorderData) { Remove-Item (Join-Path $env:USERPROFILE '.screenpipe') -Recurse -Force -ErrorAction SilentlyContinue; Write-Host 'Deleted the recorder data (.screenpipe).' }
else { Write-Host "The recorder's own data is in $(Join-Path $env:USERPROFILE '.screenpipe') (delete it to free space)." }

Set-Location $env:TEMP
Remove-Item $Root -Recurse -Force -ErrorAction SilentlyContinue
Write-Host 'Activity Log was removed.'
