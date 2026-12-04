# Watches the Claude desktop app through Windows UI Automation (the accessibility API screen
# readers use) and prints one JSON line whenever what it shows changes:
#   {"running":true,"foreground":false,"chat":"Timesheet webform automation",
#    "messages":[{"n":31,"total":32,"raw":"You said: ...\n..."}, ...]}
# Started and stopped by sp-viewer.mjs while Claude is being recorded. Read-only: it never
# clicks, types or changes anything in Claude. Nothing is written to disk here.
param([int]$IntervalMs = 3000, [int]$LastMessages = 8, [int]$ParentPid = 0)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class SpFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }
'@

$A = [Windows.Automation.AutomationElement]
$TS = [Windows.Automation.TreeScope]
$docCond = New-Object Windows.Automation.PropertyCondition($A::AutomationIdProperty, 'RootWebArea')
$groupCond = New-Object Windows.Automation.PropertyCondition($A::ControlTypeProperty, [Windows.Automation.ControlType]::Group)

$last = ''
while ($true) {
    # exit with the viewer, even if it was killed without cleaning up
    if ($ParentPid -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { exit 0 }
    $state = @{ running = $false }
    try {
        $p = Get-Process claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($p) {
            $state.running = $true
            $state.foreground = ([SpFg]::GetForegroundWindow() -eq $p.MainWindowHandle)
            $root = $A::FromHandle($p.MainWindowHandle)
            $doc = $root.FindFirst($TS::Descendants, $docCond)
            if ($doc) {
                $state.chat = ($doc.Current.Name -replace '\s+-\s+Claude$', '')
                $groups = @($doc.FindAll($TS::Descendants, $groupCond) | Where-Object { $_.Current.Name -match '^Message (\d+) of (\d+)$' })
                $tp = $null
                try { $tp = $doc.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern) } catch {}
                $state.messages = @($groups | Select-Object -Last $LastMessages | ForEach-Object {
                    $null = $_.Current.Name -match '^Message (\d+) of (\d+)$'
                    $raw = if ($tp) { $tp.RangeFromChild($_).GetText(20000) } else { $_.Current.Name }
                    @{ n = [int]$Matches[1]; total = [int]$Matches[2]; raw = $raw }
                })
            }
        }
    } catch {
        $state.error = $_.Exception.Message
    }
    $line = $state | ConvertTo-Json -Depth 4 -Compress
    if ($line -ne $last) { [Console]::Out.WriteLine($line); [Console]::Out.Flush(); $last = $line }
    Start-Sleep -Milliseconds $IntervalMs
}
