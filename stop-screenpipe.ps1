# Stops the screenpipe recorder started by start-screenpipe.ps1 (and its npx/node wrappers)
Get-Process screenpipe -ErrorAction SilentlyContinue | Stop-Process
Get-CimInstance Win32_Process |
    Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'screenpipe' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
Write-Host 'screenpipe stopped.'
