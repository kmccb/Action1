# Clear queued print jobs and restart the spooler.
$ErrorActionPreference = 'Stop'
Stop-Service -Name Spooler -Force
$queue = Join-Path $env:WinDir 'System32\spool\PRINTERS'
if (Test-Path -LiteralPath $queue) {
    Get-ChildItem -LiteralPath $queue -File -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
}
Start-Service -Name Spooler
Write-Output "Print spooler restarted on $env:COMPUTERNAME; queued jobs cleared."
